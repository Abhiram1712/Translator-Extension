import { getExtensionApi } from '../shared/browser';
import type { TranslationTone } from '../shared/types';

const IDB_NAME = 'qwen_live_translator_cache_v1';
const IDB_STORE = 'paragraphs';
const STORAGE_CACHE_KEY = 'qwen_paragraph_cache_v1';
const MAX_MEMORY_ENTRIES = 2000;
const MAX_STORAGE_ENTRIES = 800;

/**
 * Fast deterministic FNV-1a 64-bit style dual hash for 0 ms paragraph lookup.
 */
export function hashParagraphKey(tone: TranslationTone, sourceText: string): string {
  const normalized = sourceText.replace(/\s+/g, ' ').trim();
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i++) {
    const c = normalized.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c ^ (i & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  return `${tone}:${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}:${normalized.length}`;
}

/**
 * Multi-tier paragraph translation cache:
 * 1. Synchronous in-memory Map (0 ms lookup)
 * 2. IndexedDB store (large per-origin persistence)
 * 3. chrome.storage.local mirror (shared cross-site persistence across refreshes)
 */
export class ParagraphCache {
  private readonly mem = new Map<string, string>();
  private idbPromise: Promise<IDBDatabase | null> | null = null;
  private initialized = false;
  private flushTimer: number | null = null;

  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    // Warm from chrome.storage.local
    try {
      const api = getExtensionApi();
      const res = await api.storage.local.get(STORAGE_CACHE_KEY);
      const saved = res?.[STORAGE_CACHE_KEY] as Record<string, string> | undefined;
      if (saved && typeof saved === 'object') {
        for (const [k, v] of Object.entries(saved)) {
          if (typeof v === 'string') {
            this.mem.set(k, v);
          }
        }
      }
    } catch {
      // Ignore storage access errors
    }

    // Warm from IndexedDB
    try {
      const db = await this.openDb();
      if (!db) return;
      await new Promise<void>((resolve) => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const store = tx.objectStore(IDB_STORE);
        const req = store.openCursor();
        let count = 0;
        req.onsuccess = () => {
          const cursor = req.result;
          if (cursor && count < MAX_MEMORY_ENTRIES) {
            const val = cursor.value as { key: string; translation: string } | undefined;
            if (val?.key && typeof val.translation === 'string') {
              this.mem.set(val.key, val.translation);
              count++;
            }
            cursor.continue();
          } else {
            resolve();
          }
        };
        req.onerror = () => resolve();
      });
    } catch {
      // IndexedDB unavailable in sandboxed context; in-memory + storage.local remain active
    }
  }

  get(tone: TranslationTone, sourceText: string): string | undefined {
    const key = hashParagraphKey(tone, sourceText);
    const hit = this.mem.get(key);
    if (hit !== undefined) {
      // Refresh LRU ordering
      this.mem.delete(key);
      this.mem.set(key, hit);
    }
    return hit;
  }

  set(tone: TranslationTone, sourceText: string, translation: string): void {
    const clean = translation.trim();
    if (!clean) return;
    const key = hashParagraphKey(tone, sourceText);

    if (this.mem.has(key)) {
      this.mem.delete(key);
    }
    this.mem.set(key, clean);

    while (this.mem.size > MAX_MEMORY_ENTRIES) {
      const oldest = this.mem.keys().next().value;
      if (oldest === undefined) break;
      this.mem.delete(oldest);
    }

    void this.writeIdbEntry(key, clean);
    this.scheduleStorageFlush();
  }

  private openDb(): Promise<IDBDatabase | null> {
    if (typeof indexedDB === 'undefined') return Promise.resolve(null);
    if (this.idbPromise) return this.idbPromise;

    this.idbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(IDB_STORE)) {
            db.createObjectStore(IDB_STORE, { keyPath: 'key' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });

    return this.idbPromise;
  }

  private async writeIdbEntry(key: string, translation: string): Promise<void> {
    try {
      const db = await this.openDb();
      if (!db) return;
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put({ key, translation, updatedAt: Date.now() });
    } catch {
      // Ignore IDB write failures
    }
  }

  private scheduleStorageFlush(): void {
    if (this.flushTimer !== null) return;
    this.flushTimer = window.setTimeout(() => {
      this.flushTimer = null;
      void this.flushToStorage();
    }, 800);
  }

  private async flushToStorage(): Promise<void> {
    try {
      const api = getExtensionApi();
      const entries = Array.from(this.mem.entries()).slice(-MAX_STORAGE_ENTRIES);
      const compact: Record<string, string> = {};
      for (const [k, v] of entries) {
        compact[k] = v;
      }
      await api.storage.local.set({ [STORAGE_CACHE_KEY]: compact });
    } catch {
      // Ignore storage quota errors
    }
  }
}
