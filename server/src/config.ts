import 'dotenv/config';
import path from 'node:path';
import type { LLMProviderType } from './types.js';

function parseIntEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

function parseFloatEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

export interface ServerConfig {
  host: string;
  port: number;
  llmProvider: LLMProviderType;
  llmBaseUrl: string;
  llmApiKey: string;
  defaultModel: string;
  /** Strictly capped at 8192 to keep Qwen2.5-7B-Instruct (4-bit) + q8_0 KV cache inside 6 GB VRAM. */
  numCtx: number;
  maxPredictTokens: number;
  temperature: number;
  defaultChunkTargetTokens: number;
  minChunkTokens: number;
  maxChunkTokens: number;
  llmConcurrency: number;
  rateLimitCooldownMs: number;
  requestTimeoutMs: number;
  maxRetries: number;
  cacheFilePath: string;
  cacheMaxMemoryEntries: number;
  corsOrigin: string;
  serverAuthToken: string;
}

export function loadConfig(): ServerConfig {
  const providerRaw = (process.env.LLM_PROVIDER ?? 'ollama').toLowerCase().trim();
  const llmProvider: LLMProviderType = providerRaw === 'openai' ? 'openai' : 'ollama';

  const fallbackModel =
    llmProvider === 'ollama' ? 'qwen2.5:7b-instruct-q4_K_M' : 'gemini-3.5-flash-lite';
  const defaultModel = (
    process.env.LLM_MODEL ||
    process.env.DEFAULT_MODEL ||
    fallbackModel
  ).trim();

  return {
    host: process.env.HOST ?? '0.0.0.0',
    port: parseIntEnv('PORT', 8787, 1, 65535),
    llmProvider,
    llmBaseUrl: (process.env.LLM_BASE_URL ?? 'http://localhost:11434').trim().replace(/\/+$/, ''),
    llmApiKey: (process.env.LLM_API_KEY ?? '').trim(),
    defaultModel,
    numCtx: parseIntEnv('NUM_CTX', 8192, 2048, 8192),
    maxPredictTokens: parseIntEnv('MAX_PREDICT_TOKENS', 3600, 256, 4096),
    temperature: parseFloatEnv('TEMPERATURE', 0.2, 0, 1.5),
    defaultChunkTargetTokens: parseIntEnv('DEFAULT_CHUNK_TARGET_TOKENS', 1850, 800, 2400),
    minChunkTokens: parseIntEnv('MIN_CHUNK_TOKENS', 1500, 500, 2000),
    maxChunkTokens: parseIntEnv('MAX_CHUNK_TOKENS', 2200, 1200, 2600),
    llmConcurrency: parseIntEnv('LLM_CONCURRENCY', 1, 1, 4),
    rateLimitCooldownMs: parseIntEnv('RATE_LIMIT_COOLDOWN_MS', 250, 0, 5000),
    requestTimeoutMs: parseIntEnv('REQUEST_TIMEOUT_MS', 120000, 5000, 600000),
    maxRetries: parseIntEnv('MAX_RETRIES', 2, 0, 5),
    cacheFilePath: path.resolve(process.cwd(), process.env.CACHE_FILE_PATH ?? './data/translation-cache.json'),
    cacheMaxMemoryEntries: parseIntEnv('CACHE_MAX_MEMORY_ENTRIES', 500, 50, 10000),
    corsOrigin: process.env.CORS_ORIGIN ?? '*',
    serverAuthToken: (process.env.SERVER_AUTH_TOKEN ?? '').trim()
  };
}
