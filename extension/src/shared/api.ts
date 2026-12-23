import type {
  ExtensionSettings,
  GlossaryMap,
  GlossaryResponse,
  HealthResponse,
  TranslationJob,
  TranslationTone
} from './types';

function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

function buildServerHeaders(
  settings: { serverAuthToken?: string },
  extra?: Record<string, string>
): Record<string, string> {
  const headers: Record<string, string> = { ...(extra ?? {}) };
  const token = settings.serverAuthToken?.trim();
  if (token) {
    headers['X-Server-Token'] = token;
  }
  return headers;
}

function buildLlmOverridePayload(
  settings: Pick<ExtensionSettings, 'model' | 'llmBaseUrlOverride' | 'llmApiKey' | 'llmProvider'>
) {
  return {
    model: settings.model.trim() || undefined,
    llmBaseUrl: settings.llmBaseUrlOverride.trim() || undefined,
    llmProvider: settings.llmProvider !== 'server' ? settings.llmProvider : undefined,
    llmApiKey: settings.llmApiKey.trim() || undefined
  };
}

export async function checkServerHealth(
  settings: Pick<
    ExtensionSettings,
    'backendUrl' | 'llmBaseUrlOverride' | 'llmApiKey' | 'llmProvider'
  > & { serverAuthToken?: string }
): Promise<HealthResponse> {
  const base = normalizeBaseUrl(settings.backendUrl);
  const params = new URLSearchParams();
  if (settings.llmBaseUrlOverride.trim()) {
    params.set('llmBaseUrl', settings.llmBaseUrlOverride.trim());
  }
  if (settings.llmProvider !== 'server') {
    params.set('llmProvider', settings.llmProvider);
  }
  const qs = params.toString();
  const url = `${base}/api/health${qs ? `?${qs}` : ''}`;

  const headers = buildServerHeaders(settings);
  if (settings.llmApiKey.trim()) {
    headers['X-LLM-API-Key'] = settings.llmApiKey.trim();
  }

  const res = await fetch(url, { method: 'GET', headers });
  if (!res.ok) {
    throw new Error(`Server health check failed (${res.status})`);
  }
  return (await res.json()) as HealthResponse;
}

export interface StreamTextCallbacks {
  onPhase?: (phase: 'draft' | 'polish') => void;
  onChunk: (delta: string, fullText: string, phase?: 'draft' | 'polish') => void;
  onDone: (payload: {
    translation: string;
    tone?: TranslationTone;
    polishPass?: boolean;
    model: string;
    cached: boolean;
    durationMs: number;
  }) => void;
  onError: (message: string) => void;
}

export async function streamTranslateText(
  settings: ExtensionSettings,
  params: {
    text: string;
    tone?: TranslationTone;
    polishPass?: boolean;
    jobId?: string;
    glossary?: GlossaryMap;
    context?: string;
  },
  callbacks: StreamTextCallbacks,
  signal?: AbortSignal
): Promise<void> {
  const base = normalizeBaseUrl(settings.backendUrl);
  const res = await fetch(`${base}/api/translate/text`, {
    method: 'POST',
    headers: buildServerHeaders(settings, {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream'
    }),
    body: JSON.stringify({
      text: params.text,
      tone: params.tone ?? settings.tone,
      polishPass: params.polishPass ?? settings.polishPass,
      jobId: params.jobId ?? settings.activeJobId,
      glossary: params.glossary,
      context: params.context,
      stream: true,
      ...buildLlmOverridePayload(settings)
    }),
    signal
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => res.statusText);
    throw new Error(errText || `HTTP ${res.status}`);
  }

  if (!res.body) {
    throw new Error('Server returned an empty stream');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let currentEvent = 'message';

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';

    for (const rawLine of lines) {
      const line = rawLine.trimEnd();
      if (!line) {
        currentEvent = 'message';
        continue;
      }
      if (line.startsWith('event:')) {
        currentEvent = line.slice(6).trim();
        continue;
      }
      if (line.startsWith('data:')) {
        const jsonStr = line.slice(5).trim();
        try {
          const data = JSON.parse(jsonStr) as Record<string, unknown>;
          if (currentEvent === 'phase') {
            const phase = data.phase === 'polish' ? 'polish' : 'draft';
            callbacks.onPhase?.(phase);
          } else if (currentEvent === 'chunk') {
            const phase = data.phase === 'polish' ? 'polish' : 'draft';
            callbacks.onChunk(String(data.delta ?? ''), String(data.text ?? ''), phase);
          } else if (currentEvent === 'done') {
            callbacks.onDone({
              translation: String(data.translation ?? ''),
              tone: data.tone as TranslationTone | undefined,
              polishPass: Boolean(data.polishPass),
              model: String(data.model ?? settings.model),
              cached: Boolean(data.cached),
              durationMs: Number(data.durationMs ?? 0)
            });
          } else if (currentEvent === 'error') {
            callbacks.onError(String(data.error ?? 'Translation failed'));
          }
        } catch {
          // Ignore malformed partial SSE frames
        }
      }
    }
  }
}

export interface StreamBatchCallbacks {
  onBlock: (block: { id: string; translation: string; cached: boolean }) => void;
  onDone: (summary: {
    totalBlocks: number;
    translatedCount: number;
    cachedCount: number;
    durationMs: number;
  }) => void;
  onError: (message: string) => void;
}

export async function streamTranslateBatch(
  settings: ExtensionSettings,
  params: {
    blocks: Array<{ id: string; text: string }>;
    tone?: TranslationTone;
  },
  callbacks: StreamBatchCallbacks,
  signal?: AbortSignal
): Promise<void> {
  const base = normalizeBaseUrl(settings.backendUrl);
  const res = await fetch(`${base}/api/translate/batch`, {
    method: 'POST',
    headers: buildServerHeaders(settings, {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream'
    }),
    body: JSON.stringify({
      blocks: params.blocks,
      tone: params.tone ?? settings.tone,
      ...buildLlmOverridePayload(settings)
    }),
    signal
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => res.statusText);
    throw new Error(errText || `HTTP ${res.status}`);
  }

  if (!res.body) {
    throw new Error('Server returned an empty batch stream');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let currentEvent = 'message';

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';

    for (const rawLine of lines) {
      const line = rawLine.trimEnd();
      if (!line) {
        currentEvent = 'message';
        continue;
      }
      if (line.startsWith('event:')) {
        currentEvent = line.slice(6).trim();
        continue;
      }
      if (line.startsWith('data:')) {
        const jsonStr = line.slice(5).trim();
        try {
          const data = JSON.parse(jsonStr) as Record<string, unknown>;
          if (currentEvent === 'block') {
            callbacks.onBlock({
              id: String(data.id ?? ''),
              translation: String(data.translation ?? ''),
              cached: Boolean(data.cached)
            });
          } else if (currentEvent === 'done') {
            callbacks.onDone({
              totalBlocks: Number(data.totalBlocks ?? 0),
              translatedCount: Number(data.translatedCount ?? 0),
              cachedCount: Number(data.cachedCount ?? 0),
              durationMs: Number(data.durationMs ?? 0)
            });
          } else if (currentEvent === 'error') {
            callbacks.onError(String(data.error ?? 'Batch translation failed'));
          }
        } catch {
          // Ignore malformed partial SSE frames
        }
      }
    }
  }
}

export async function startDocumentTranslation(
  settings: ExtensionSettings,
  payload: {
    text?: string;
    blocks?: Array<{ id: string; tag: string; text: string }>;
    title?: string;
    url?: string;
    tone?: TranslationTone;
    polishPass?: boolean;
    glossary?: GlossaryMap;
    lockedTerms?: string[];
  }
): Promise<{
  jobId: string;
  status: string;
  totalChunks: number;
  estimatedTokens: number;
  glossaryVersion: number;
}> {
  const base = normalizeBaseUrl(settings.backendUrl);
  const res = await fetch(`${base}/api/translate/document`, {
    method: 'POST',
    headers: buildServerHeaders(settings, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      ...payload,
      chunkTargetTokens: settings.chunkTargetTokens,
      tone: payload.tone ?? settings.tone,
      polishPass: payload.polishPass ?? settings.polishPass,
      ...buildLlmOverridePayload(settings)
    })
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error((err as { error?: string }).error || `HTTP ${res.status}`);
  }
  return res.json();
}

export async function getDocumentStatus(
  settings: Pick<ExtensionSettings, 'backendUrl'> & { serverAuthToken?: string },
  jobId: string
): Promise<TranslationJob> {
  const base = normalizeBaseUrl(settings.backendUrl);
  const res = await fetch(`${base}/api/translate/status/${encodeURIComponent(jobId)}`, {
    headers: buildServerHeaders(settings)
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error((err as { error?: string }).error || `HTTP ${res.status}`);
  }
  return res.json();
}

export async function cancelDocumentJob(
  settings: Pick<ExtensionSettings, 'backendUrl'> & { serverAuthToken?: string },
  jobId: string
): Promise<TranslationJob> {
  const base = normalizeBaseUrl(settings.backendUrl);
  const res = await fetch(`${base}/api/translate/cancel/${encodeURIComponent(jobId)}`, {
    method: 'POST',
    headers: buildServerHeaders(settings)
  });
  if (!res.ok) {
    throw new Error(`Cancel failed (${res.status})`);
  }
  return res.json();
}

export async function getGlossary(
  settings: Pick<ExtensionSettings, 'backendUrl'> & { serverAuthToken?: string },
  jobId: string
): Promise<GlossaryResponse> {
  const base = normalizeBaseUrl(settings.backendUrl);
  const res = await fetch(`${base}/api/glossary/${encodeURIComponent(jobId || 'default')}`, {
    headers: buildServerHeaders(settings)
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch glossary (${res.status})`);
  }
  return res.json();
}

export async function updateGlossaryEntry(
  settings: Pick<ExtensionSettings, 'backendUrl'> & { serverAuthToken?: string },
  payload: {
    jobId: string;
    term?: string;
    translation?: string;
    entries?: GlossaryMap;
    locked?: boolean;
    remove?: boolean;
  }
): Promise<GlossaryResponse> {
  const base = normalizeBaseUrl(settings.backendUrl);
  const res = await fetch(`${base}/api/glossary`, {
    method: 'POST',
    headers: buildServerHeaders(settings, { 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload)
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error((err as { error?: string }).error || `HTTP ${res.status}`);
  }
  return res.json();
}
