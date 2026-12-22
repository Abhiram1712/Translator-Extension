import type { ServerConfig } from '../config.js';
import type { LLMChatOptions, LLMClient, LLMProviderType } from '../types.js';
import {
  PermanentLLMError,
  TransientLLMError,
  isTransientHttpStatus,
  withExponentialBackoff
} from './retry.js';

export function isGeminiBaseUrl(baseUrl: string): boolean {
  return baseUrl.toLowerCase().includes('generativelanguage.googleapis.com');
}

/**
 * Resolves the OpenAI-compatible resource URL cleanly across:
 * - Google AI Studio Gemini OpenAI endpoint (`.../v1beta/openai` -> `.../v1beta/openai/chat/completions`)
 * - Standard OpenAI / vLLM / Ollama OpenAI endpoints (`.../v1` -> `.../v1/chat/completions`)
 * - Bare llama.cpp / local host bases (`http://localhost:8080` -> `http://localhost:8080/v1/chat/completions`)
 */
export function buildOpenAIEndpoint(
  baseUrl: string,
  resource: 'chat/completions' | 'models'
): string {
  const clean = baseUrl.trim().replace(/\/+$/, '');
  if (clean.endsWith('/chat/completions')) {
    return resource === 'chat/completions'
      ? clean
      : `${clean.slice(0, -'/chat/completions'.length)}/models`;
  }
  if (clean.endsWith('/models')) {
    return resource === 'models'
      ? clean
      : `${clean.slice(0, -'/models'.length)}/chat/completions`;
  }
  if (/\/(v1|openai)$/i.test(clean)) {
    return `${clean}/${resource}`;
  }
  return `${clean}/v1/${resource}`;
}

/**
 * Converts an AI Studio base URL (e.g. https://generativelanguage.googleapis.com/v1beta/openai)
 * into the native Gemini REST streamGenerateContent SSE endpoint.
 */
export function buildGeminiRestStreamUrl(baseUrl: string, model: string): string {
  const clean = baseUrl
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/openai$/i, '');
  const versionBase = /\/v1(alpha|beta)?$/i.test(clean) ? clean : `${clean}/v1beta`;
  const cleanModel = model.replace(/^models\//, '');
  return `${versionBase}/models/${encodeURIComponent(cleanModel)}:streamGenerateContent?alt=sse`;
}

/**
 * Selects minimal/zero thinking configuration per Gemini model generation
 * without mixing mutually exclusive fields.
 */
export function buildGeminiThinkingConfig(
  model: string
): { thinkingLevel: 'minimal' } | { thinkingBudget: 0 } | undefined {
  if (/gemini-(3|4)/i.test(model)) {
    return { thinkingLevel: 'minimal' };
  }
  if (/gemini-2\.5/i.test(model)) {
    return { thinkingBudget: 0 };
  }
  return undefined;
}

function buildAuthHeaders(apiKey?: string): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const token = apiKey?.trim();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

function parseRetryAfterMs(res: Response): number | undefined {
  const header = res.headers.get('retry-after');
  if (!header) return undefined;
  const seconds = Number.parseFloat(header);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(seconds * 1000, 30000);
  }
  return undefined;
}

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

  private resolveTarget(
    options?: Pick<LLMChatOptions, 'baseUrl' | 'provider' | 'apiKey'>
  ): {
    baseUrl: string;
    provider: LLMProviderType;
    apiKey: string;
  } {
    const rawUrl = (options?.baseUrl ?? this.config.llmBaseUrl).trim().replace(/\/+$/, '');
    const provider = options?.provider ?? this.config.llmProvider;
    const apiKey = (options?.apiKey ?? this.config.llmApiKey).trim();
    return { baseUrl: rawUrl, provider, apiKey };
  }

  async chat(options: LLMChatOptions): Promise<string> {
    return withExponentialBackoff(() => this.executeChatOnce(options), {
      maxRetries: this.config.maxRetries,
      signal: options.signal
    });
  }

  async chatStream(options: LLMChatOptions, onDelta: (delta: string) => void): Promise<string> {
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
    const { baseUrl, provider, apiKey } = this.resolveTarget(options);
    const enforcedNumCtx = Math.min(options.numCtx || this.config.numCtx, 8192);
    const { signal, cleanup, didTimeout } = combineSignals(
      options.signal,
      this.config.requestTimeoutMs
    );

    try {
      const endpoint =
        provider === 'openai'
          ? buildOpenAIEndpoint(baseUrl, 'chat/completions')
          : `${baseUrl}/api/chat`;

      const payload =
        provider === 'openai'
          ? {
              model: options.model,
              messages: options.messages,
              temperature: options.temperature,
              max_tokens: options.maxPredictTokens,
              ...(options.minimalThinking && isGeminiBaseUrl(baseUrl)
                ? { reasoning_effort: 'minimal' }
                : {}),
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
        headers: buildAuthHeaders(apiKey),
        body: JSON.stringify(payload),
        signal
      });

      if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        const msg = `LLM HTTP ${res.status}: ${bodyText || res.statusText}`;
        if (isTransientHttpStatus(res.status)) {
          throw new TransientLLMError(msg, res.status, undefined, parseRetryAfterMs(res));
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
        throw new TransientLLMError(
          `LLM request timed out after ${this.config.requestTimeoutMs}ms`,
          408,
          err
        );
      }
      if (err instanceof PermanentLLMError || err instanceof TransientLLMError) {
        throw err;
      }
      if (options.signal?.aborted) {
        throw err;
      }
      throw new TransientLLMError(
        err instanceof Error ? err.message : 'Failed to reach LLM backend',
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
    const { baseUrl, provider, apiKey } = this.resolveTarget(options);
    const enforcedNumCtx = Math.min(options.numCtx || this.config.numCtx, 8192);
    const { signal, cleanup, didTimeout } = combineSignals(
      options.signal,
      this.config.requestTimeoutMs
    );

    const useGeminiRestStream = provider === 'openai' && isGeminiBaseUrl(baseUrl);

    try {
      let endpoint: string;
      let headers: Record<string, string>;
      let payload: unknown;

      if (useGeminiRestStream) {
        endpoint = buildGeminiRestStreamUrl(baseUrl, options.model);
        headers = { 'Content-Type': 'application/json' };
        if (apiKey) {
          headers['x-goog-api-key'] = apiKey;
        }
        const systemText = options.messages
          .filter((m) => m.role === 'system')
          .map((m) => m.content)
          .join('\n\n');
        const contents = options.messages
          .filter((m) => m.role !== 'system')
          .map((m) => ({
            role: m.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: m.content }]
          }));
        const thinkingConfig =
          options.minimalThinking !== false ? buildGeminiThinkingConfig(options.model) : undefined;

        payload = {
          ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
          contents,
          generationConfig: {
            temperature: options.temperature,
            maxOutputTokens: options.maxPredictTokens,
            ...(thinkingConfig ? { thinkingConfig } : {})
          }
        };
      } else if (provider === 'openai') {
        endpoint = buildOpenAIEndpoint(baseUrl, 'chat/completions');
        headers = buildAuthHeaders(apiKey);
        payload = {
          model: options.model,
          messages: options.messages,
          temperature: options.temperature,
          max_tokens: options.maxPredictTokens,
          stream: true
        };
      } else {
        endpoint = `${baseUrl}/api/chat`;
        headers = buildAuthHeaders(apiKey);
        payload = {
          model: options.model,
          messages: options.messages,
          stream: true,
          options: {
            num_ctx: enforcedNumCtx,
            num_predict: options.maxPredictTokens,
            temperature: options.temperature
          }
        };
      }

      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal
      });

      if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        const msg = `LLM HTTP ${res.status}: ${bodyText || res.statusText}`;
        if (isTransientHttpStatus(res.status)) {
          throw new TransientLLMError(msg, res.status, undefined, parseRetryAfterMs(res));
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

          if (useGeminiRestStream) {
            if (!line.startsWith('data:')) continue;
            const jsonPart = line.slice(5).trim();
            if (!jsonPart || jsonPart === '[DONE]') continue;
            try {
              const parsed = JSON.parse(jsonPart) as {
                candidates?: Array<{
                  content?: { parts?: Array<{ text?: string; thought?: boolean }> };
                }>;
                error?: { message?: string };
              };
              if (parsed.error?.message) {
                throw new PermanentLLMError(parsed.error.message);
              }
              const parts = parsed.candidates?.[0]?.content?.parts ?? [];
              for (const part of parts) {
                if (part.thought) continue;
                const delta = part.text ?? '';
                if (delta) {
                  fullText += delta;
                  onDelta(delta);
                }
              }
            } catch (parseErr) {
              if (parseErr instanceof PermanentLLMError) throw parseErr;
            }
          } else if (provider === 'openai') {
            if (!line.startsWith('data:')) continue;
            const jsonPart = line.slice(5).trim();
            if (jsonPart === '[DONE]') continue;
            try {
              const parsed = JSON.parse(jsonPart) as {
                choices?: Array<{ delta?: { content?: string } }>;
                error?: { message?: string };
              };
              if (parsed.error?.message) {
                throw new PermanentLLMError(parsed.error.message);
              }
              const delta = parsed.choices?.[0]?.delta?.content ?? '';
              if (delta) {
                fullText += delta;
                onDelta(delta);
              }
            } catch (parseErr) {
              if (parseErr instanceof PermanentLLMError) throw parseErr;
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
        throw new TransientLLMError(
          `LLM stream timed out after ${this.config.requestTimeoutMs}ms`,
          408,
          err
        );
      }
      if (err instanceof PermanentLLMError || err instanceof TransientLLMError) {
        throw err;
      }
      if (options.signal?.aborted) {
        throw err;
      }
      throw new TransientLLMError(
        err instanceof Error ? err.message : 'Failed to stream from LLM backend',
        undefined,
        err
      );
    } finally {
      cleanup();
    }
  }

  async checkHealth(
    baseUrlOverride?: string,
    providerOverride?: LLMProviderType,
    apiKeyOverride?: string
  ): Promise<{
    reachable: boolean;
    provider: LLMProviderType;
    baseUrl: string;
    hasApiKey: boolean;
    models: string[];
    error?: string;
  }> {
    const { baseUrl, provider, apiKey } = this.resolveTarget({
      baseUrl: baseUrlOverride,
      provider: providerOverride,
      apiKey: apiKeyOverride
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const endpoint =
        provider === 'openai'
          ? buildOpenAIEndpoint(baseUrl, 'models')
          : `${baseUrl}/api/tags`;

      const headers: Record<string, string> = {};
      if (apiKey) {
        headers.Authorization = `Bearer ${apiKey}`;
      }

      const res = await fetch(endpoint, { headers, signal: controller.signal });
      if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        return {
          reachable: false,
          provider,
          baseUrl,
          hasApiKey: Boolean(apiKey),
          models: [],
          error: `HTTP ${res.status} from ${endpoint}${bodyText ? `: ${bodyText.slice(0, 160)}` : ''}`
        };
      }
      const data = (await res.json()) as {
        models?: Array<{ name?: string }>;
        data?: Array<{ id?: string }>;
      };
      const isGemini = isGeminiBaseUrl(baseUrl);
      const models =
        provider === 'openai'
          ? (data.data ?? [])
              .map((m) => (isGemini && m.id ? m.id.replace(/^models\//, '') : m.id))
              .filter((id): id is string => Boolean(id))
          : (data.models ?? []).map((m) => m.name).filter((name): name is string => Boolean(name));

      return {
        reachable: true,
        provider,
        baseUrl,
        hasApiKey: Boolean(apiKey),
        models
      };
    } catch (err) {
      return {
        reachable: false,
        provider,
        baseUrl,
        hasApiKey: Boolean(apiKey),
        models: [],
        error: err instanceof Error ? err.message : 'Connection failed'
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
