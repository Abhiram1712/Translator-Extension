import crypto from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import type { ServerConfig } from './config.js';
import type { LLMClient } from './types.js';
import { LocalLLMClient } from './llm/provider.js';
import { TranslationCache } from './cache/cache.js';
import { TranslationService } from './pipeline/translator.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerTranslateRoutes } from './routes/translate.js';
import { registerGlossaryRoutes } from './routes/glossary.js';

export interface AppContext {
  app: FastifyInstance;
  config: ServerConfig;
  cache: TranslationCache;
  translator: TranslationService;
}

function tokensEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export async function createApp(overrides?: {
  config?: Partial<ServerConfig>;
  llmClient?: LLMClient;
  cache?: TranslationCache;
}): Promise<AppContext> {
  const { loadConfig } = await import('./config.js');
  const baseConfig = loadConfig();
  const config: ServerConfig = {
    ...baseConfig,
    ...overrides?.config,
    // Strictly enforce <= 8192 context window regardless of overrides
    numCtx: Math.min(overrides?.config?.numCtx ?? baseConfig.numCtx, 8192)
  };

  const app = Fastify({
    logger: process.env.NODE_ENV !== 'test',
    bodyLimit: 10 * 1024 * 1024, // 10 MB for large Chinese markdown/text documents
    keepAliveTimeout: 65000, // Exceeds Render / Envoy proxy idle timeout to avoid 502 resets
    requestTimeout: 0 // Allow long-running SSE streams & chunked jobs
  });

  await app.register(cors, {
    origin: config.corsOrigin === '*' ? true : config.corsOrigin.split(',').map((s) => s.trim()),
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'Accept',
      'X-LLM-API-Key',
      'X-Server-Token'
    ],
    credentials: false
  });

  // Support Chromium Private Network Access (PNA) preflights + optional SERVER_AUTH_TOKEN guard
  app.addHook('onRequest', async (request, reply) => {
    reply.header('Access-Control-Allow-Private-Network', 'true');

    if (!config.serverAuthToken) return;
    if (request.method === 'OPTIONS') return;
    if (!request.url.startsWith('/api/')) return;

    const headerToken =
      typeof request.headers['x-server-token'] === 'string'
        ? request.headers['x-server-token'].trim()
        : '';
    const authHeader =
      typeof request.headers.authorization === 'string' ? request.headers.authorization.trim() : '';
    const bearerToken = authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim()
      : '';
    const provided = headerToken || bearerToken;

    if (!provided || !tokensEqual(provided, config.serverAuthToken)) {
      return reply.code(401).send({
        error: 'Unauthorized: missing or invalid server access token (X-Server-Token).'
      });
    }
  });

  const cache =
    overrides?.cache ?? new TranslationCache(config.cacheFilePath, config.cacheMaxMemoryEntries);
  await cache.init();

  app.addHook('onClose', async () => {
    await cache.flush();
  });

  const llm = overrides?.llmClient ?? new LocalLLMClient(config);
  const translator = new TranslationService(config, llm, cache);

  registerHealthRoutes(app, { config, llm, cache });
  registerTranslateRoutes(app, { config, translator });
  registerGlossaryRoutes(app, { translator });

  return { app, config, cache, translator };
}
