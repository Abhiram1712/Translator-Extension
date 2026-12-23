import { LocalLLMClient } from '../../server/src/llm/provider.js';
import { selectPromptGlossary } from '../../server/src/pipeline/glossary.js';
import {
  BatchLineStreamParser,
  buildLiveBatchMessages,
  buildPolishPassMessages,
  buildTextTranslationMessages,
  resolveTranslationTone
} from '../../server/src/pipeline/prompts.js';
import type {
  GlossaryMap,
  GlossaryUpdateRequest,
  LLMClient,
  LLMProviderType,
  TranslateBatchRequest,
  TranslateDocumentRequest,
  TranslateTextRequest
} from '../../server/src/types.js';
import { buildWorkerCacheKey, sha256Hex, WorkerTranslationCache } from './cache.js';
import { buildWorkerConfig, type WorkerEnv } from './env.js';
import { TranslatorJobDO } from './jobDo.js';

export { TranslatorJobDO };

function constantTimeEqual(aStr: string, bStr: string): boolean {
  const enc = new TextEncoder();
  const a = enc.encode(aStr);
  const b = enc.encode(bStr);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function resolveCorsOrigin(request: Request, configuredOrigin: string): string {
  const origin = request.headers.get('origin') ?? '*';
  if (configuredOrigin === '*') return '*';
  const allowed = configuredOrigin.split(',').map((s) => s.trim());
  return allowed.includes(origin) ? origin : allowed[0] ?? '*';
}

function buildCorsHeaders(request: Request, configuredOrigin: string): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': resolveCorsOrigin(request, configuredOrigin),
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers':
      'Content-Type, Authorization, Accept, X-LLM-API-Key, X-Server-Token',
    'Access-Control-Allow-Private-Network': 'true'
  };
}

function withCors(response: Response, request: Request, configuredOrigin: string): Response {
  const headers = new Headers(response.headers);
  const cors = buildCorsHeaders(request, configuredOrigin);
  for (const [k, v] of Object.entries(cors)) {
    headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

function jsonResponse(
  data: unknown,
  request: Request,
  configuredOrigin: string,
  status = 200
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...buildCorsHeaders(request, configuredOrigin)
    }
  });
}

function createSseStream(
  request: Request,
  configuredOrigin: string,
  run: (emit: (event: string, payload: unknown) => Promise<void>, signal: AbortSignal) => Promise<void>
): Response {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  const ac = new AbortController();

  let closed = false;
  let writeChain: Promise<void> = Promise.resolve();

  const closeStream = async () => {
    if (closed) return;
    try {
      await writeChain;
    } catch {
      // Ignore write errors on disconnect
    }
    if (closed) return;
    closed = true;
    clearInterval(keepAlive);
    try {
      await writer.close();
    } catch {
      // Ignore already closed writer
    }
  };

  const keepAlive = setInterval(() => {
    if (closed) return;
    writeChain = writeChain
      .then(async () => {
        if (!closed) {
          await writer.write(encoder.encode(': keepalive\n\n'));
        }
      })
      .catch(() => {
        ac.abort();
        void closeStream();
      });
  }, 15000);

  request.signal?.addEventListener(
    'abort',
    () => {
      ac.abort(new DOMException('Client disconnected', 'AbortError'));
      closed = true;
      clearInterval(keepAlive);
      void writer.abort().catch(() => undefined);
    },
    { once: true }
  );

  const emit = (event: string, payload: unknown): Promise<void> => {
    if (closed) return Promise.resolve();
    const chunk = encoder.encode(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    writeChain = writeChain.then(async () => {
      if (!closed) {
        await writer.write(chunk);
      }
    });
    return writeChain;
  };

  void (async () => {
    try {
      await run(emit, ac.signal);
    } catch (err) {
      if (!closed) {
        const message = err instanceof Error ? err.message : 'Stream failed';
        await emit('error', { error: message }).catch(() => undefined);
      }
    } finally {
      await closeStream();
    }
  })();

  return new Response(readable, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      ...buildCorsHeaders(request, configuredOrigin)
    }
  });
}

function createInIsolateFallbackStub(
  jobId: string,
  env: WorkerEnv,
  llmOverride: LLMClient | undefined,
  ctx: ExecutionContext
): { fetch: (req: Request) => Promise<Response> } {
  const mem = new Map<string, unknown>();
  const mockState = {
    storage: {
      get: async <T>(key: string) => mem.get(key) as T | undefined,
      put: async <T>(key: string, val: T) => {
        mem.set(key, val);
      }
    },
    waitUntil: (p: Promise<unknown>) => ctx.waitUntil(p)
  } as unknown as DurableObjectState;

  const instance = new TranslatorJobDO(mockState, env, llmOverride);
  return {
    fetch: (req: Request) => instance.fetch(req)
  };
}

export function createWorkerHandler(deps?: {
  llmClient?: LLMClient;
  cache?: WorkerTranslationCache;
}) {
  const cache = deps?.cache ?? new WorkerTranslationCache(400);
  const fallbackDos = new Map<string, { fetch: (req: Request) => Promise<Response> }>();

  const getJobStub = (jobId: string, env: WorkerEnv, ctx: ExecutionContext) => {
    if (env.TRANSLATOR_JOBS) {
      const id = env.TRANSLATOR_JOBS.idFromName(jobId);
      return env.TRANSLATOR_JOBS.get(id);
    }
    let stub = fallbackDos.get(jobId);
    if (!stub) {
      stub = createInIsolateFallbackStub(jobId, env, deps?.llmClient, ctx);
      fallbackDos.set(jobId, stub);
    }
    return stub;
  };

  return {
    async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
      const config = buildWorkerConfig(env);
      const url = new URL(request.url);
      const pathname = url.pathname;

      if (request.method === 'OPTIONS') {
        return new Response(null, {
          status: 204,
          headers: buildCorsHeaders(request, config.corsOrigin)
        });
      }

      // Optional SERVER_AUTH_TOKEN check for /api/* routes
      if (config.serverAuthToken && pathname.startsWith('/api/')) {
        const headerToken = (request.headers.get('x-server-token') ?? '').trim();
        const authHeader = (request.headers.get('authorization') ?? '').trim();
        const bearerToken = authHeader.toLowerCase().startsWith('bearer ')
          ? authHeader.slice(7).trim()
          : '';
        const provided = headerToken || bearerToken;

        if (!provided || !constantTimeEqual(provided, config.serverAuthToken)) {
          return jsonResponse(
            { error: 'Unauthorized: missing or invalid server access token (X-Server-Token).' },
            request,
            config.corsOrigin,
            401
          );
        }
      }

      const llm = deps?.llmClient ?? new LocalLLMClient(config);

      // Liveness endpoints
      if (request.method === 'GET' && pathname === '/') {
        return jsonResponse(
          {
            status: 'ok',
            runtime: 'cloudflare-worker',
            service: 'qwen-translator-server',
            llmProvider: config.llmProvider,
            defaultModel: config.defaultModel,
            authRequired: Boolean(config.serverAuthToken),
            endpoints: [
              '/healthz',
              '/api/health',
              '/api/translate/text',
              '/api/translate/batch',
              '/api/translate/document',
              '/api/glossary/:jobId'
            ]
          },
          request,
          config.corsOrigin
        );
      }

      if (request.method === 'GET' && pathname === '/healthz') {
        return jsonResponse(
          {
            status: 'ok',
            runtime: 'cloudflare-worker',
            service: 'qwen-translator-server'
          },
          request,
          config.corsOrigin
        );
      }

      if (request.method === 'GET' && (pathname === '/health' || pathname === '/api/health')) {
        const llmBaseUrl = url.searchParams.get('llmBaseUrl') || undefined;
        const llmProvider = (url.searchParams.get('llmProvider') as LLMProviderType | null) || undefined;
        const apiKeyHeader = (request.headers.get('x-llm-api-key') ?? '').trim() || undefined;

        const llmStatus = await llm.checkHealth(llmBaseUrl, llmProvider, apiKeyHeader);
        return jsonResponse(
          {
            status: 'ok',
            runtime: 'cloudflare-worker',
            service: 'qwen-translator-server',
            llmProvider: config.llmProvider,
            defaultModel: config.defaultModel,
            authRequired: Boolean(config.serverAuthToken),
            numCtx: config.numCtx,
            chunkRange: {
              min: config.minChunkTokens,
              default: config.defaultChunkTargetTokens,
              max: config.maxChunkTokens
            },
            llm: llmStatus
          },
          request,
          config.corsOrigin
        );
      }

      // POST /api/translate/text
      if (request.method === 'POST' && pathname === '/api/translate/text') {
        const body = (await request.json().catch(() => ({}))) as TranslateTextRequest;
        if (!body.text || typeof body.text !== 'string' || !body.text.trim()) {
          return jsonResponse(
            { error: 'Field "text" must be a non-empty string.' },
            request,
            config.corsOrigin,
            400
          );
        }

        const model = body.model?.trim() || config.defaultModel;
        const tone = resolveTranslationTone(body.tone, body.style);
        const polishPass = Boolean(body.polishPass);
        const text = body.text.trim();

        // Merge session glossary from Durable Object if jobId is specified
        const mergedGlossary: GlossaryMap = {};
        let glossaryVersion = 0;
        if (body.jobId) {
          try {
            const stub = getJobStub(body.jobId, env, ctx);
            const gRes = await stub.fetch(
              new Request(
                `https://do.internal/internal/glossary?jobId=${encodeURIComponent(body.jobId)}`
              )
            );
            if (gRes.ok) {
              const gJson = (await gRes.json()) as { glossary?: GlossaryMap; version?: number };
              Object.assign(mergedGlossary, gJson.glossary ?? {});
              glossaryVersion = gJson.version ?? 0;
            }
          } catch {
            // Proceed cleanly if glossary lookup fails
          }
        }
        if (body.glossary) {
          for (const [k, v] of Object.entries(body.glossary)) {
            if (typeof v === 'string' && k.trim() && v.trim()) {
              mergedGlossary[k.trim()] = v.trim();
            }
          }
          glossaryVersion = glossaryVersion || 1;
        }

        const promptGlossary = selectPromptGlossary(mergedGlossary, new Set(), text, 30);
        const chunkHash = await sha256Hex(text);
        const prevContextHash = await sha256Hex(
          `${body.context ?? ''}::${await sha256Hex(JSON.stringify(promptGlossary))}`
        );
        const cacheKey = await buildWorkerCacheKey({
          kind: 'text',
          model,
          tone,
          polishPass,
          chunkHash,
          glossaryVersion,
          prevContextHash
        });

        const acceptHeader = request.headers.get('accept') ?? '';
        const wantsStream =
          body.stream === true ||
          (body.stream !== false && acceptHeader.includes('text/event-stream'));

        if (!wantsStream) {
          const started = Date.now();
          const cached = await cache.get(cacheKey);
          if (cached) {
            return jsonResponse(
              {
                translation: cached.translation,
                tone,
                polishPass,
                model,
                cached: true,
                durationMs: Date.now() - started
              },
              request,
              config.corsOrigin
            );
          }

          try {
            const messages = buildTextTranslationMessages({
              text,
              tone,
              glossary: promptGlossary,
              context: body.context
            });
            let finalText = (
              await llm.chat({
                model,
                messages,
                numCtx: config.numCtx,
                maxPredictTokens: Math.min(config.maxPredictTokens, 2048),
                temperature: config.temperature,
                minimalThinking: !polishPass,
                baseUrl: body.llmBaseUrl,
                provider: body.llmProvider,
                apiKey: body.llmApiKey
              })
            ).trim();

            if (polishPass && finalText) {
              const polished = await llm.chat({
                model,
                messages: buildPolishPassMessages({
                  draftEnglish: finalText,
                  tone,
                  glossary: promptGlossary
                }),
                numCtx: config.numCtx,
                maxPredictTokens: Math.min(config.maxPredictTokens, 2048),
                temperature: Math.min(config.temperature, 0.2),
                baseUrl: body.llmBaseUrl,
                provider: body.llmProvider,
                apiKey: body.llmApiKey
              });
              if (polished.trim()) finalText = polished.trim();
            }

            cache.set(
              cacheKey,
              {
                translation: finalText,
                model,
                tone,
                polishPass,
                glossaryVersion,
                chunkHash,
                createdAt: Date.now()
              },
              (p) => ctx.waitUntil(p)
            );

            return jsonResponse(
              {
                translation: finalText,
                tone,
                polishPass,
                model,
                cached: false,
                durationMs: Date.now() - started
              },
              request,
              config.corsOrigin
            );
          } catch (err) {
            return jsonResponse(
              { error: err instanceof Error ? err.message : 'Translation failed' },
              request,
              config.corsOrigin,
              502
            );
          }
        }

        return createSseStream(request, config.corsOrigin, async (emit, signal) => {
          const started = Date.now();
          const cached = await cache.get(cacheKey);
          if (cached) {
            const phase = polishPass ? 'polish' : 'draft';
            await emit('phase', { phase });
            await emit('chunk', { delta: cached.translation, text: cached.translation, phase });
            await emit('done', {
              translation: cached.translation,
              tone,
              polishPass,
              model,
              cached: true,
              durationMs: Date.now() - started
            });
            return;
          }

          let draftAcc = '';
          let polishAcc = '';
          await emit('phase', { phase: 'draft' });

          const draftRaw = await llm.chatStream(
            {
              model,
              messages: buildTextTranslationMessages({
                text,
                tone,
                glossary: promptGlossary,
                context: body.context
              }),
              numCtx: config.numCtx,
              maxPredictTokens: Math.min(config.maxPredictTokens, 2048),
              temperature: config.temperature,
              minimalThinking: !polishPass,
              baseUrl: body.llmBaseUrl,
              provider: body.llmProvider,
              apiKey: body.llmApiKey,
              signal
            },
            (delta) => {
              draftAcc += delta;
              void emit('chunk', { delta, text: draftAcc, phase: 'draft' });
            }
          );

          let finalText = draftRaw.trim();

          if (polishPass && finalText) {
            await emit('phase', { phase: 'polish' });
            const polished = await llm.chatStream(
              {
                model,
                messages: buildPolishPassMessages({
                  draftEnglish: finalText,
                  tone,
                  glossary: promptGlossary
                }),
                numCtx: config.numCtx,
                maxPredictTokens: Math.min(config.maxPredictTokens, 2048),
                temperature: Math.min(config.temperature, 0.2),
                baseUrl: body.llmBaseUrl,
                provider: body.llmProvider,
                apiKey: body.llmApiKey,
                signal
              },
              (delta) => {
                polishAcc += delta;
                void emit('chunk', { delta, text: polishAcc, phase: 'polish' });
              }
            );
            if (polished.trim()) finalText = polished.trim();
          }

          cache.set(
            cacheKey,
            {
              translation: finalText,
              model,
              tone,
              polishPass,
              glossaryVersion,
              chunkHash,
              createdAt: Date.now()
            },
            (p) => ctx.waitUntil(p)
          );

          await emit('done', {
            translation: finalText,
            tone,
            polishPass,
            model,
            cached: false,
            durationMs: Date.now() - started
          });
        });
      }

      // POST /api/translate/batch
      if (request.method === 'POST' && pathname === '/api/translate/batch') {
        const body = (await request.json().catch(() => ({}))) as TranslateBatchRequest;
        if (!Array.isArray(body.blocks) || body.blocks.length === 0) {
          return jsonResponse(
            { error: 'Field "blocks" must be a non-empty array.' },
            request,
            config.corsOrigin,
            400
          );
        }

        const model = body.model?.trim() || config.defaultModel;
        const tone = resolveTranslationTone(body.tone, body.style);
        const cleanBlocks = body.blocks
          .map((b) => ({ id: String(b.id).trim(), text: String(b.text ?? '').trim() }))
          .filter((b) => b.id && b.text);

        return createSseStream(request, config.corsOrigin, async (emit, signal) => {
          const started = Date.now();
          let cachedCount = 0;
          let translatedCount = 0;
          const uncached: Array<{ id: string; text: string; cacheKey: string; chunkHash: string }> =
            [];

          for (const block of cleanBlocks) {
            const chunkHash = await sha256Hex(block.text);
            const cacheKey = await buildWorkerCacheKey({
              kind: 'block',
              model,
              tone,
              polishPass: false,
              chunkHash,
              glossaryVersion: 0
            });
            const cached = await cache.get(cacheKey);
            if (cached) {
              cachedCount++;
              translatedCount++;
              await emit('block', { id: block.id, translation: cached.translation, cached: true });
            } else {
              uncached.push({ ...block, cacheKey, chunkHash });
            }
          }

          if (uncached.length > 0) {
            const byId = new Map(uncached.map((b) => [b.id, b]));
            const parser = new BatchLineStreamParser();
            const emitItems = (items: Array<{ id: string; translation: string }>) => {
              for (const item of items) {
                const meta = byId.get(item.id);
                if (!meta) continue;
                translatedCount++;
                cache.set(
                  meta.cacheKey,
                  {
                    translation: item.translation,
                    model,
                    tone,
                    polishPass: false,
                    glossaryVersion: 0,
                    chunkHash: meta.chunkHash,
                    createdAt: Date.now()
                  },
                  (p) => ctx.waitUntil(p)
                );
                void emit('block', { id: item.id, translation: item.translation, cached: false });
              }
            };

            await llm.chatStream(
              {
                model,
                messages: buildLiveBatchMessages({
                  blocks: uncached.map((b) => ({ id: b.id, text: b.text })),
                  tone
                }),
                numCtx: config.numCtx,
                maxPredictTokens: Math.min(config.maxPredictTokens, 3600),
                temperature: config.temperature,
                minimalThinking: true,
                baseUrl: body.llmBaseUrl,
                provider: body.llmProvider,
                apiKey: body.llmApiKey,
                signal
              },
              (delta) => {
                const parsed = parser.push(delta);
                if (parsed.length > 0) {
                  emitItems(parsed);
                }
              }
            );

            emitItems(parser.flush());
          }

          await emit('done', {
            totalBlocks: cleanBlocks.length,
            translatedCount,
            cachedCount,
            tone,
            model,
            durationMs: Date.now() - started
          });
        });
      }

      // POST /api/translate/document
      if (request.method === 'POST' && pathname === '/api/translate/document') {
        const body = (await request.json().catch(() => ({}))) as TranslateDocumentRequest;
        const hasText = typeof body.text === 'string' && body.text.trim().length > 0;
        const hasBlocks = Array.isArray(body.blocks) && body.blocks.some((b) => b.text?.trim());
        if (!hasText && !hasBlocks) {
          return jsonResponse(
            { error: 'Either non-empty "text" or non-empty "blocks" must be provided.' },
            request,
            config.corsOrigin,
            400
          );
        }

        const jobId = crypto.randomUUID();
        const stub = getJobStub(jobId, env, ctx);
        const doRes = await stub.fetch(
          new Request('https://do.internal/internal/document', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...body, jobId })
          })
        );
        return withCors(doRes, request, config.corsOrigin);
      }

      // GET /api/translate/status/:jobId
      const statusMatch = pathname.match(/^\/api\/translate\/status\/([^/]+)$/);
      if (request.method === 'GET' && statusMatch) {
        const jobId = decodeURIComponent(statusMatch[1]);
        const stub = getJobStub(jobId, env, ctx);
        const doRes = await stub.fetch(new Request('https://do.internal/internal/status'));
        return withCors(doRes, request, config.corsOrigin);
      }

      // POST /api/translate/cancel/:jobId
      const cancelMatch = pathname.match(/^\/api\/translate\/cancel\/([^/]+)$/);
      if (request.method === 'POST' && cancelMatch) {
        const jobId = decodeURIComponent(cancelMatch[1]);
        const stub = getJobStub(jobId, env, ctx);
        const doRes = await stub.fetch(
          new Request('https://do.internal/internal/cancel', { method: 'POST' })
        );
        return withCors(doRes, request, config.corsOrigin);
      }

      // GET /api/glossary/:jobId
      const glossaryGetMatch = pathname.match(/^\/api\/glossary\/([^/]+)$/);
      if (request.method === 'GET' && glossaryGetMatch) {
        const jobId = decodeURIComponent(glossaryGetMatch[1]);
        const stub = getJobStub(jobId, env, ctx);
        const doRes = await stub.fetch(
          new Request(`https://do.internal/internal/glossary?jobId=${encodeURIComponent(jobId)}`)
        );
        return withCors(doRes, request, config.corsOrigin);
      }

      // POST /api/glossary
      if (request.method === 'POST' && pathname === '/api/glossary') {
        const body = (await request.json().catch(() => ({}))) as GlossaryUpdateRequest;
        const jobId = body.jobId?.trim() || 'default';
        if (!body.term && !body.entries) {
          return jsonResponse(
            { error: 'Provide either "term" + "translation" (or "remove": true) or "entries".' },
            request,
            config.corsOrigin,
            400
          );
        }
        const stub = getJobStub(jobId, env, ctx);
        const doRes = await stub.fetch(
          new Request('https://do.internal/internal/glossary', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...body, jobId })
          })
        );
        return withCors(doRes, request, config.corsOrigin);
      }

      // DELETE /api/glossary/:jobId/:term
      const glossaryDelMatch = pathname.match(/^\/api\/glossary\/([^/]+)\/(.+)$/);
      if (request.method === 'DELETE' && glossaryDelMatch) {
        const jobId = decodeURIComponent(glossaryDelMatch[1]);
        const term = decodeURIComponent(glossaryDelMatch[2]);
        const stub = getJobStub(jobId, env, ctx);
        const doRes = await stub.fetch(
          new Request('https://do.internal/internal/glossary', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jobId, term, remove: true })
          })
        );
        return withCors(doRes, request, config.corsOrigin);
      }

      return jsonResponse({ error: 'Not found' }, request, config.corsOrigin, 404);
    }
  };
}

export default createWorkerHandler();
