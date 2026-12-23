import type { LLMProviderType, ServerConfig } from '../../server/src/types.js';

export interface WorkerEnv {
  LLM_PROVIDER?: string;
  LLM_BASE_URL?: string;
  LLM_API_KEY?: string;
  LLM_MODEL?: string;
  DEFAULT_MODEL?: string;
  SERVER_AUTH_TOKEN?: string;
  CORS_ORIGIN?: string;
  NUM_CTX?: string;
  MAX_PREDICT_TOKENS?: string;
  TEMPERATURE?: string;
  DEFAULT_CHUNK_TARGET_TOKENS?: string;
  MIN_CHUNK_TOKENS?: string;
  MAX_CHUNK_TOKENS?: string;
  LLM_CONCURRENCY?: string;
  REQUEST_TIMEOUT_MS?: string;
  MAX_RETRIES?: string;
  TRANSLATOR_JOBS?: DurableObjectNamespace;
}

function parseIntOpt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

function parseFloatOpt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

export function buildWorkerConfig(env: WorkerEnv): ServerConfig {
  const providerRaw = (env.LLM_PROVIDER ?? 'openai').toLowerCase().trim();
  const llmProvider: LLMProviderType = providerRaw === 'ollama' ? 'ollama' : 'openai';

  const fallbackModel =
    llmProvider === 'ollama' ? 'qwen2.5:7b-instruct-q4_K_M' : 'gemini-3.5-flash-lite';
  const defaultModel = (env.LLM_MODEL || env.DEFAULT_MODEL || fallbackModel).trim();

  const defaultBaseUrl =
    llmProvider === 'ollama'
      ? 'http://localhost:11434'
      : 'https://generativelanguage.googleapis.com/v1beta/openai';

  return {
    host: '0.0.0.0',
    port: 8787,
    llmProvider,
    llmBaseUrl: (env.LLM_BASE_URL ?? defaultBaseUrl).trim().replace(/\/+$/, ''),
    llmApiKey: (env.LLM_API_KEY ?? '').trim(),
    defaultModel,
    numCtx: parseIntOpt(env.NUM_CTX, 8192, 2048, 8192),
    maxPredictTokens: parseIntOpt(env.MAX_PREDICT_TOKENS, 3600, 256, 4096),
    temperature: parseFloatOpt(env.TEMPERATURE, 0.2, 0, 1.5),
    defaultChunkTargetTokens: parseIntOpt(env.DEFAULT_CHUNK_TARGET_TOKENS, 1850, 800, 2400),
    minChunkTokens: parseIntOpt(env.MIN_CHUNK_TOKENS, 1500, 500, 2000),
    maxChunkTokens: parseIntOpt(env.MAX_CHUNK_TOKENS, 2200, 1200, 2600),
    llmConcurrency: parseIntOpt(env.LLM_CONCURRENCY, 1, 1, 4),
    rateLimitCooldownMs: 0,
    requestTimeoutMs: parseIntOpt(env.REQUEST_TIMEOUT_MS, 120000, 5000, 600000),
    maxRetries: parseIntOpt(env.MAX_RETRIES, 2, 0, 5),
    cacheFilePath: '/tmp/translation-cache.json',
    cacheMaxMemoryEntries: 500,
    corsOrigin: env.CORS_ORIGIN ?? '*',
    serverAuthToken: (env.SERVER_AUTH_TOKEN ?? '').trim()
  };
}
