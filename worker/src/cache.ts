import type { GlossaryMap, TranslationTone } from '../../server/src/types.js';

export interface WorkerCachedTranslation {
  translation: string;
  extractedGlossary?: GlossaryMap;
  model: string;
  tone: TranslationTone;
  polishPass: boolean;
  glossaryVersion: number;
  chunkHash: string;
  createdAt: number;
}

const encoder = new TextEncoder();

export async function sha256Hex(text: string): Promise<string> {
  const bytes = encoder.encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const view = new Uint8Array(digest);
  let out = '';
  for (let i = 0; i < view.length; i++) {
    out += view[i].toString(16).padStart(2, '0');
  }
  return out;
}

export async function buildWorkerCacheKey(params: {
  kind: 'text' | 'chunk' | 'block';
  model: string;
  tone: TranslationTone;
  polishPass: boolean;
  chunkHash: string;
  glossaryVersion: number;
  prevContextHash?: string;
}): Promise<string> {
  const raw = [
    params.kind,
    params.model,
    `tone:${params.tone}`,
    `polish:${params.polishPass ? 1 : 0}`,
    params.chunkHash,
    `gv:${params.glossaryVersion}`,
    params.prevContextHash ? `ctx:${params.prevContextHash}` : 'ctx:none'
  ].join('|');
  return sha256Hex(raw);
}

/**
 * Edge-safe translation cache using isolate memory + Cloudflare Edge Cache API (`caches.default`)
 * with safe in-memory fallback when running outside workerd (e.g., unit tests).
 */
export class WorkerTranslationCache {
  private readonly mem = new Map<string, WorkerCachedTranslation>();
  private readonly maxEntries: number;

  constructor(maxEntries = 400) {
    this.maxEntries = maxEntries;
  }

  private getEdgeCache(): Cache | null {
    try {
      const cacheStorage = (globalThis as unknown as { caches?: { default?: Cache } }).caches;
      return cacheStorage?.default ?? null;
    } catch {
      return null;
    }
  }

  private toCacheUrl(key: string): string {
    return `https://cache.translator.local/v1/${encodeURIComponent(key)}`;
  }

  async get(key: string): Promise<WorkerCachedTranslation | undefined> {
    const localHit = this.mem.get(key);
    if (localHit) {
      this.mem.delete(key);
      this.mem.set(key, localHit);
      return localHit;
    }

    const edgeCache = this.getEdgeCache();
    if (!edgeCache) return undefined;

    try {
      const matched = await edgeCache.match(this.toCacheUrl(key));
      if (!matched) return undefined;
      const parsed = (await matched.json()) as WorkerCachedTranslation;
      if (parsed && typeof parsed.translation === 'string') {
        this.rememberLocal(key, parsed);
        return parsed;
      }
    } catch {
      // Ignore cache API read issues
    }
    return undefined;
  }

  set(key: string, value: WorkerCachedTranslation, waitUntil?: (p: Promise<unknown>) => void): void {
    this.rememberLocal(key, value);

    const edgeCache = this.getEdgeCache();
    if (!edgeCache) return;

    const putPromise = edgeCache
      .put(
        this.toCacheUrl(key),
        new Response(JSON.stringify(value), {
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'public, max-age=86400'
          }
        })
      )
      .catch(() => undefined);

    if (waitUntil) {
      waitUntil(putPromise);
    } else {
      void putPromise;
    }
  }

  private rememberLocal(key: string, value: WorkerCachedTranslation): void {
    if (this.mem.has(key)) {
      this.mem.delete(key);
    }
    this.mem.set(key, value);
    while (this.mem.size > this.maxEntries) {
      const oldest = this.mem.keys().next().value;
      if (oldest === undefined) break;
      this.mem.delete(oldest);
    }
  }
}
