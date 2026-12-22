import type { ServerConfig } from '../config.js';
import type { LLMChatOptions, LLMClient, LLMProviderType } from '../types.js';
import {
  PermanentLLMError,
  TransientLLMError,
  isTransientHttpStatus,
  withExponentialBackoff
} from './retry.js';

function combineSignals(parentSignal: AbortSignal | undefined, timeoutMs: number): {
  signal: AbortSignal;
  cleanup: () => void;
  didTimeout: () => boolean;
} {
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new TransientLLMError(`LLM request timed out after ${timeoutMs}ms`, 408));
  }, timeoutMs);

  const onParentAbort = () => {
    controller.abort(parentSignal?.reason ?? new DOMException('Aborted', 'AbortError'));
  };

  if (parentSignal) {
    if (parentSignal.aborted) {
      onParentAbort();
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    },
    didTimeout: () => timedOut
  };
}

export class LocalLLMClient implements LLMClient {
  private readonly config: ServerConfig;

  constructor(config: ServerConfig) {
    this.config = config;
  }

  private resolveTarget(options?: Pick<LLMChatOptions, 'baseUrl' | 'provider'>): {
    baseUrl: string;
    provider: LLMProviderType;
  } {
    const rawUrl = (options?.baseUrl ?? this.config.llmBaseUrl).trim().replace(/\/+$/, '');
    const provider = options?.provider ?? this.config.llmProvider;
    return { baseUrl: rawUrl, provider };
  }

  async chat(options: LLMChatOptions): Promise<string> {
    return withExponentialBackoff(
      () => this.executeChatOnce(options),
      {
        maxRetries: this.config.maxRetries,
        signal: options.signal
      }
    );
  }

  async chatStream(options: LLMChatOptions, onDelta: (delta: string) => void): Promise<string> {
    // Only retry if streaming fails before emitting tokens; once tokens flow, avoid duplicating text.
    let emittedAny = false;
    return withExponentialBackoff(
      async () => {
        if (emittedAny) {
          throw new PermanentLLMError('Stream interrupted mid-response');
        }
        return this.executeChatStreamOnce(options, (delta) => {
          emittedAny = true;
          onDelta(delta);
        });
      },
      {
        maxRetries: this.config.maxRetries,
        signal: options.signal
      }
    );
  }

  private async executeChatOnce(options: LLMChatOptions): Promise<string> {
    const { baseUrl, provider } = this.resolveTarget(options);
    // Strict 8192 context cap for 6 GB VRAM safety
    const enforcedNumCtx = Math.min(options.numCtx || this.config.numCtx, 8192);
    const { signal, cleanup, didTimeout } = combineSignals(options.signal, this.config.requestTimeoutMs);

    try {
      const endpoint =
        provider === 'openai' ? `${baseUrl}/v1/chat/completions` : `${baseUrl}/api/chat`;

      const payload =
        provider === 'openai'
          ? {
              model: options.model,
              messages: options.messages,
              temperature: options.temperature,
              max_tokens: options.maxPredictTokens,
              n_ctx: enforcedNumCtx,
              stream: false
            }
          : {
              model: options.model,
              messages: options.messages,
              stream: false,
              options: {
                num_ctx: enforcedNumCtx,
                num_predict: options.maxPredictTokens,
                temperature: options.temperature
              }
            };

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal
      });

      if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        const msg = `LLM HTTP ${res.status}: ${bodyText || res.statusText}`;
        if (isTransientHttpStatus(res.status)) {
          throw new TransientLLMError(msg, res.status);
        }
        throw new PermanentLLMError(msg, res.status);
      }

      const data = (await res.json()) as Record<string, unknown>;
      if (provider === 'openai') {
        const choices = data.choices as Array<{ message?: { content?: string } }> | undefined;
        const text = choices?.[0]?.message?.content;
        if (typeof text !== 'string') {
          throw new PermanentLLMError('Malformed OpenAI-compatible response from LLM backend');
        }
        return text;
      }

      const message = data.message as { content?: string } | undefined;
      if (typeof message?.content === 'string') {
        return message.content;
      }
      if (typeof data.response === 'string') {
        return data.response;
      }
      throw new PermanentLLMError('Malformed Ollama response from LLM backend');
    } catch (err) {
      if (didTimeout()) {
        throw new TransientLLMError(`LLM request timed out after ${this.config.requestTimeoutMs}ms`, 408, err);
      }
      if (err instanceof PermanentLLMError || err instanceof TransientLLMError) {
        throw err;
      }
      if (options.signal?.aborted) {
        throw err;
      }
      throw new TransientLLMError(
        err instanceof Error ? err.message : 'Failed to reach local LLM backend',
        undefined,
        err
      );
    } finally {
      cleanup();
    }
  }

  private async executeChatStreamOnce(
    options: LLMChatOptions,
    onDelta: (delta: string) => void
  ): Promise<string> {
    const { baseUrl, provider } = this.resolveTarget(options);
    const enforcedNumCtx = Math.min(options.numCtx || this.config.numCtx, 8192);
    const { signal, cleanup, didTimeout } = combineSignals(options.signal, this.config.requestTimeoutMs);

    try {
      const endpoint =
        provider === 'openai' ? `${baseUrl}/v1/chat/completions` : `${baseUrl}/api/chat`;

      const payload =
        provider === 'openai'
          ? {
              model: options.model,
              messages: options.messages,
              temperature: options.temperature,
              max_tokens: options.maxPredictTokens,
              n_ctx: enforcedNumCtx,
              stream: true
            }
          : {
              model: options.model,
              messages: options.messages,
              stream: true,
              options: {
                num_ctx: enforcedNumCtx,
                num_predict: options.maxPredictTokens,
                temperature: options.temperature
              }
            };

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal
      });

      if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        const msg = `LLM HTTP ${res.status}: ${bodyText || res.statusText}`;
        if (isTransientHttpStatus(res.status)) {
          throw new TransientLLMError(msg, res.status);
        }
        throw new PermanentLLMError(msg, res.status);
      }

      if (!res.body) {
        throw new TransientLLMError('Empty response stream from LLM backend');
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let fullText = '';

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) continue;

          if (provider === 'openai') {
            if (!line.startsWith('data:')) continue;
            const jsonPart = line.slice(5).trim();
            if (jsonPart === '[DONE]') continue;
            try {
              const parsed = JSON.parse(jsonPart) as {
                choices?: Array<{ delta?: { content?: string } }>;
              };
              const delta = parsed.choices?.[0]?.delta?.content ?? '';
              if (delta) {
                fullText += delta;
                onDelta(delta);
              }
            } catch {
              // Ignore partial non-JSON lines
            }
          } else {
            try {
              const parsed = JSON.parse(line) as {
                message?: { content?: string };
                response?: string;
                error?: string;
              };
              if (parsed.error) {
                throw new PermanentLLMError(parsed.error);
              }
              const delta = parsed.message?.content ?? parsed.response ?? '';
              if (delta) {
                fullText += delta;
                onDelta(delta);
              }
            } catch (parseErr) {
              if (parseErr instanceof PermanentLLMError) throw parseErr;
            }
          }
        }
      }

      return fullText;
    } catch (err) {
      if (didTimeout()) {
        throw new TransientLLMError(`LLM stream timed out after ${this.config.requestTimeoutMs}ms`, 408, err);
      }
      if (err instanceof PermanentLLMError || err instanceof TransientLLMError) {
        throw err;
      }
      if (options.signal?.aborted) {
        throw err;
      }
      throw new TransientLLMError(
        err instanceof Error ? err.message : 'Failed to stream from local LLM backend',
        undefined,
        err
      );
    } finally {
      cleanup();
    }
  }

  async checkHealth(baseUrlOverride?: string, providerOverride?: LLMProviderType): Promise<{
    reachable: boolean;
    provider: LLMProviderType;
    baseUrl: string;
    models: string[];
    error?: string;
  }> {
    const { baseUrl, provider } = this.resolveTarget({
      baseUrl: baseUrlOverride,
      provider: providerOverride
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const endpoint = provider === 'openai' ? `${baseUrl}/v1/models` : `${baseUrl}/api/tags`;
      const res = await fetch(endpoint, { signal: controller.signal });
      if (!res.ok) {
        return {
          reachable: false,
          provider,
          baseUrl,
          models: [],
          error: `HTTP ${res.status} from ${endpoint}`
        };
      }
      const data = (await res.json()) as {
        models?: Array<{ name?: string }>;
        data?: Array<{ id?: string }>;
      };
      const models =
        provider === 'openai'
          ? (data.data ?? []).map((m) => m.id).filter((id): id is string => Boolean(id))
          : (data.models ?? []).map((m) => m.name).filter((name): name is string => Boolean(name));

      return {
        reachable: true,
        provider,
        baseUrl,
        models
      };
    } catch (err) {
      return {
        reachable: false,
        provider,
        baseUrl,
        models: [],
        error: err instanceof Error ? err.message : 'Connection failed'
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
