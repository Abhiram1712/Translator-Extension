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

  const constantTimeEqual = (a: string, b: string): boolean => {
    const maxLen = Math.max(a.length, b.length);
    let diff = a.length ^ b.length;
    for (let i = 0; i < maxLen; i++) {
      const codeA = i < a.length ? a.charCodeAt(i) : 0;
      const codeB = i < b.length ? b.charCodeAt(i) : 0;
      diff |= codeA ^ codeB;
    }
    return diff === 0;
  };

  const app = Fastify({
    logger: process.env.NODE_ENV !== 'test',
    bodyLimit: 10 * 1024 * 1024 // 10 MB for large Chinese markdown/text documents
  });

  await app.register(cors, {
    origin: config.corsOrigin === '*' ? true : config.corsOrigin.split(',').map((s) => s.trim()),
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Accept', 'X-LLM-API-Key', 'X-Server-Token'],
    credentials: false
  });

  // Support Chromium Private Network Access (PNA) preflights when accessed from HTTPS or mobile browsers
  app.addHook('onRequest', async (request, reply) => {
    reply.header('Access-Control-Allow-Private-Network', 'true');

    const expectedToken = config.serverAuthToken;
    const isApiRoute =
      request.url === '/api' ||
      request.url.startsWith('/api/') ||
      request.url.startsWith('/api?');

    if (expectedToken && request.method !== 'OPTIONS' && isApiRoute) {
      const rawHeader = request.headers['x-server-token'];
      const providedToken =
        typeof rawHeader === 'string'
          ? rawHeader.trim()
          : Array.isArray(rawHeader)
            ? (rawHeader[0] ?? '').trim()
            : '';

      if (!constantTimeEqual(providedToken, expectedToken)) {
        return reply.code(401).send({
          error: 'Unauthorized: missing or invalid X-Server-Token header.'
        });
      }
    }
  });

  const cache = overrides?.cache ?? new TranslationCache(config.cacheFilePath, config.cacheMaxMemoryEntries);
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
