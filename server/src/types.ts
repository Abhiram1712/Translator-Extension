export type LLMProviderType = 'ollama' | 'openai';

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

export type TranslationTone = 'natural' | 'formal' | 'technical' | 'faithful';

export type JobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export type ChunkStatus = 'pending' | 'running' | 'completed' | 'failed';

export type GlossaryMap = Record<string, string>;

export interface DocumentBlockInput {
  id: string;
  tag: string;
  text: string;
}

export interface TranslatedBlock {
  id: string;
  tag: string;
  original: string;
  translation: string;
}

export interface DocumentChunk {
  index: number;
  /** Prompt-ready source text (includes @@id@@ markers when translating DOM blocks). */
  sourceText: string;
  /** Clean readable Chinese source text without internal block markers. */
  displaySourceText: string;
  estimatedTokens: number;
  blockIds?: string[];
  status: ChunkStatus;
  translatedText?: string;
  cached?: boolean;
  durationMs?: number;
  error?: string;
}

export interface TranslationJob {
  jobId: string;
  title: string;
  url?: string;
  model: string;
  tone: TranslationTone;
  polishPass: boolean;
  llmBaseUrl?: string;
  llmProvider?: LLMProviderType;
  status: JobStatus;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
  totalChunks: number;
  completedChunks: number;
  progress: number;
  estimatedTokens: number;
  glossary: GlossaryMap;
  lockedTerms: string[];
  glossaryVersion: number;
  lastTranslatedSentences: string[];
  chunks: DocumentChunk[];
  sourceBlocks?: DocumentBlockInput[];
  translatedBlocks: TranslatedBlock[];
  partialOutput: string;
  error?: string;
}

export interface TranslateTextRequest {
  text: string;
  model?: string;
  stream?: boolean;
  jobId?: string;
  glossary?: GlossaryMap;
  context?: string;
  tone?: TranslationTone;
  /** @deprecated Legacy alias mapped to tone if tone is omitted */
  style?: 'natural' | 'literal' | 'technical' | 'formal' | 'faithful';
  polishPass?: boolean;
  llmBaseUrl?: string;
  llmProvider?: LLMProviderType;
  llmApiKey?: string;
}

export interface TranslateDocumentRequest {
  text?: string;
  blocks?: DocumentBlockInput[];
  title?: string;
  url?: string;
  model?: string;
  chunkTargetTokens?: number;
  glossary?: GlossaryMap;
  lockedTerms?: string[];
  tone?: TranslationTone;
  /** @deprecated Legacy alias mapped to tone if tone is omitted */
  style?: 'natural' | 'literal' | 'technical' | 'formal' | 'faithful';
  polishPass?: boolean;
  llmBaseUrl?: string;
  llmProvider?: LLMProviderType;
  llmApiKey?: string;
}

export interface BatchBlockInput {
  id: string;
  text: string;
}

export interface TranslateBatchRequest {
  blocks: BatchBlockInput[];
  tone?: TranslationTone;
  /** @deprecated Legacy alias mapped to tone if tone is omitted */
  style?: 'natural' | 'literal' | 'technical' | 'formal' | 'faithful';
  model?: string;
  llmBaseUrl?: string;
  llmProvider?: LLMProviderType;
  llmApiKey?: string;
}

export interface GlossaryUpdateRequest {
  jobId: string;
  term?: string;
  translation?: string;
  entries?: GlossaryMap;
  locked?: boolean;
  remove?: boolean;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LLMChatOptions {
  model: string;
  messages: ChatMessage[];
  numCtx: number;
  maxPredictTokens: number;
  temperature: number;
  minimalThinking?: boolean;
  baseUrl?: string;
  provider?: LLMProviderType;
  apiKey?: string;
  signal?: AbortSignal;
}

export interface LLMStreamDelta {
  delta: string;
  done: boolean;
}

export interface LLMClient {
  chat(options: LLMChatOptions): Promise<string>;
  chatStream(options: LLMChatOptions, onDelta: (delta: string) => void): Promise<string>;
  checkHealth(
    baseUrl?: string,
    provider?: LLMProviderType,
    apiKey?: string
  ): Promise<{
    reachable: boolean;
    provider: LLMProviderType;
    baseUrl: string;
    hasApiKey?: boolean;
    models: string[];
    error?: string;
  }>;
}
