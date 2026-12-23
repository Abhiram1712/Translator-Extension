export type LLMProviderType = 'ollama' | 'openai';
export type LLMProviderSetting = 'server' | LLMProviderType;
export type TranslationTone = 'natural' | 'formal' | 'technical' | 'faithful';
export type PageDisplayMode = 'in-place' | 'bilingual' | 'side-panel';
export type ThemeMode = 'auto' | 'dark' | 'light';
export type SiteRule = 'always' | 'never';

export type GlossaryMap = Record<string, string>;

export interface ExtensionSettings {
  backendUrl: string;
  serverAuthToken: string;
  llmBaseUrlOverride: string;
  llmApiKey: string;
  llmProvider: LLMProviderSetting;
  model: string;
  chunkTargetTokens: number;
  tone: TranslationTone;
  polishPass: boolean;
  pageDisplayMode: PageDisplayMode;
  theme: ThemeMode;
  showFloatingPill: boolean;
  autoTranslatePages: boolean;
  siteRules: Record<string, SiteRule>;
  activeJobId: string;
}

export const DEFAULT_SETTINGS: ExtensionSettings = {
  backendUrl: 'http://localhost:8787',
  serverAuthToken: '',
  llmBaseUrlOverride: '',
  llmApiKey: '',
  llmProvider: 'server',
  model: '',
  chunkTargetTokens: 1850,
  tone: 'natural',
  polishPass: false,
  pageDisplayMode: 'in-place',
  theme: 'auto',
  showFloatingPill: true,
  autoTranslatePages: true,
  siteRules: {},
  activeJobId: 'default'
};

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

export interface DocumentChunkStatus {
  index: number;
  sourceText: string;
  displaySourceText: string;
  estimatedTokens: number;
  blockIds?: string[];
  status: 'pending' | 'running' | 'completed' | 'failed';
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
  tone?: TranslationTone;
  polishPass?: boolean;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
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
  chunks: DocumentChunkStatus[];
  translatedBlocks: TranslatedBlock[];
  partialOutput: string;
  error?: string;
}

export interface HealthResponse {
  status: string;
  service: string;
  llmProvider?: LLMProviderType;
  defaultModel: string;
  authRequired?: boolean;
  numCtx: number;
  chunkRange: {
    min: number;
    default: number;
    max: number;
  };
  cacheEntries: number;
  llm: {
    reachable: boolean;
    provider: LLMProviderType;
    baseUrl: string;
    hasApiKey?: boolean;
    models: string[];
    error?: string;
  };
}

export interface GlossaryResponse {
  jobId: string;
  glossary: GlossaryMap;
  lockedTerms: string[];
  version: number;
}

export interface ExtractedPagePayload {
  title: string;
  url: string;
  blocks: DocumentBlockInput[];
  totalChars: number;
}

export type PageRenderMode = 'english' | 'bilingual' | 'original';

export type ExtensionMessage =
  | { type: 'EXTRACT_PAGE' }
  | { type: 'APPLY_PAGE_TRANSLATION'; blocks: TranslatedBlock[]; mode: PageRenderMode }
  | { type: 'SET_PAGE_MODE'; mode: PageRenderMode }
  | { type: 'RESTORE_PAGE' }
  | { type: 'TRIGGER_AUTO_TRANSLATE' }
  | { type: 'OPEN_OVERLAY_WITH_TEXT'; text: string }
  | { type: 'TRANSLATE_PAGE_FROM_CONTENT' }
  | { type: 'SETTINGS_UPDATED'; settings: ExtensionSettings }
  | { type: 'OPEN_FULL_PANEL' }
  | {
      type: 'HEALTH_CHECK';
      backendUrl?: string;
      serverAuthToken?: string;
      llmBaseUrlOverride?: string;
      llmApiKey?: string;
      llmProvider?: LLMProviderSetting;
    }
  | {
      type: 'API_REQUEST';
      method: 'GET' | 'POST' | 'DELETE';
      path: string;
      body?: unknown;
      backendUrl?: string;
    };
