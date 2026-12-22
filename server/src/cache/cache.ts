import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { GlossaryMap, TranslationTone } from '../types.js';

export interface CachedTranslation {
  translation: string;
  extractedGlossary?: GlossaryMap;
  model: string;
  tone: TranslationTone;
  polishPass: boolean;
  glossaryVersion: number;
  chunkHash: string;
  createdAt: number;
}

export function hashText(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function buildCacheKey(params: {
  kind: 'text' | 'chunk' | 'block';
  model: string;
  tone: TranslationTone;
  polishPass: boolean;
  chunkHash: string;
  glossaryVersion: number;
  prevContextHash?: string;
}): string {
  const raw = [
    params.kind,
    params.model,
    `tone:${params.tone}`,
    `polish:${params.polishPass ? 1 : 0}`,
    params.chunkHash,
    `gv:${params.glossaryVersion}`,
    params.prevContextHash ? `ctx:${params.prevContextHash}` : 'ctx:none'
  ].join('|');
  return hashText(raw);
}

/**
 * Two-tier translation cache: bounded in-memory LRU Map + durable JSON file persistence.
 * Keyed by chunk hash + tone + polishPass + glossary version (+ model/context hash).
 */
export class TranslationCache {
  private readonly filePath: string;
  private readonly maxEntries: number;
  private readonly entries = new Map<string, CachedTranslation>();
  private persistChain: Promise<void> = Promise.resolve();
  private loaded = false;

  constructor(filePath: string, maxEntries = 500) {
    this.filePath = filePath;
    this.maxEntries = Math.max(50, maxEntries);
  }

  async init(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, CachedTranslation>;
      if (parsed && typeof parsed === 'object') {
        const items = Object.entries(parsed)
          .filter(([, v]) => v && typeof v.translation === 'string')
          .slice(-this.maxEntries);
        for (const [k, v] of items) {
          this.entries.set(k, v);
        }
      }
    } catch {
      // Cache file does not exist yet or is empty; start clean
    }
  }

  get(key: string): CachedTranslation | undefined {
    const found = this.entries.get(key);
    if (!found) return undefined;
    // Refresh LRU order
    this.entries.delete(key);
    this.entries.set(key, found);
    return found;
  }

  set(key: string, value: CachedTranslation): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    }
    this.entries.set(key, value);

    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }

    this.schedulePersist();
  }

  size(): number {
    return this.entries.size;
  }

  async clear(): Promise<void> {
    this.entries.clear();
    await this.flush();
  }

  private schedulePersist(): void {
    this.persistChain = this.persistChain
      .then(() => this.writeToDisk())
      .catch(() => {
        // Ignore transient write errors to keep translation pipeline resilient
      });
  }

  async flush(): Promise<void> {
    await this.persistChain;
    await this.writeToDisk();
  }

  private async writeToDisk(): Promise<void> {
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true });
    const obj: Record<string, CachedTranslation> = {};
    for (const [k, v] of this.entries.entries()) {
      obj[k] = v;
    }
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(obj), 'utf8');
    await fs.rename(tmpPath, this.filePath);
  }
}
