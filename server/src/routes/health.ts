import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ServerConfig } from '../config.js';
import type { LLMClient, LLMProviderType } from '../types.js';
import type { TranslationCache } from '../cache/cache.js';

interface HealthQuery {
  llmBaseUrl?: string;
  llmProvider?: LLMProviderType;
}

export function registerHealthRoutes(
  app: FastifyInstance,
  deps: { config: ServerConfig; llm: LLMClient; cache: TranslationCache }
): void {
  const handler = async (request: FastifyRequest<{ Querystring: HealthQuery }>) => {
    const rawHeaderKey = request.headers['x-llm-api-key'];
    const apiKeyOverride = typeof rawHeaderKey === 'string' ? rawHeaderKey.trim() : undefined;

    const llmStatus = await deps.llm.checkHealth(
      request.query?.llmBaseUrl,
      request.query?.llmProvider,
      apiKeyOverride || undefined
    );

    return {
      status: 'ok',
      service: 'qwen-translator-server',
      llmProvider: deps.config.llmProvider,
      defaultModel: deps.config.defaultModel,
      authRequired: Boolean(deps.config.serverAuthToken),
      numCtx: deps.config.numCtx,
      chunkRange: {
        min: deps.config.minChunkTokens,
        default: deps.config.defaultChunkTargetTokens,
        max: deps.config.maxChunkTokens
      },
      cacheEntries: deps.cache.size(),
      llm: llmStatus
    };
  };

  app.get('/', async () => ({
    status: 'ok',
    service: 'qwen-translator-server',
    llmProvider: deps.config.llmProvider,
    defaultModel: deps.config.defaultModel,
    authRequired: Boolean(deps.config.serverAuthToken),
    endpoints: [
      '/health',
      '/healthz',
      '/api/health',
      '/api/translate/text',
      '/api/translate/document',
      '/api/translate/status/:jobId',
      '/api/translate/cancel/:jobId',
      '/api/glossary/:jobId'
    ]
  }));
  app.get('/healthz', async () => ({ status: 'ok' }));
  app.get<{ Querystring: HealthQuery }>('/health', handler);
  app.get<{ Querystring: HealthQuery }>('/api/health', handler);
}
