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
  app.get('/', async () => ({
    status: 'ok',
    service: 'qwen-translator-server',
    llmProvider: deps.config.llmProvider,
    defaultModel: deps.config.defaultModel,
    authRequired: Boolean(deps.config.serverAuthToken),
    endpoints: [
      '/healthz',
      '/api/health',
      '/api/translate/text',
      '/api/translate/batch',
      '/api/translate/document',
      '/api/glossary/:jobId'
    ]
  }));

  // Zero-dependency liveness endpoint for Render healthCheckPath (never hits upstream LLM APIs)
  app.get('/healthz', async () => ({
    status: 'ok',
    service: 'qwen-translator-server',
    uptimeSec: Math.round(process.uptime())
  }));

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

  app.get<{ Querystring: HealthQuery }>('/health', handler);
  app.get<{ Querystring: HealthQuery }>('/api/health', handler);
}
