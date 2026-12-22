import type { GlossaryMap } from '../types.js';

export function normalizeGlossaryEntry(term: string, translation: string): [string, string] | null {
  const cleanTerm = term.trim();
  const cleanTrans = translation.trim();
  if (!cleanTerm || !cleanTrans) return null;
  if (cleanTerm.length > 48 || cleanTrans.length > 140) return null;
  if (cleanTerm === cleanTrans) return null;
  return [cleanTerm, cleanTrans];
}

export interface MergeGlossaryResult {
  addedCount: number;
  updatedCount: number;
  changed: boolean;
}

/**
 * Merges incoming glossary pairs into an existing glossary map while respecting user-locked terms.
 */
export function mergeGlossary(
  target: GlossaryMap,
  lockedTerms: Set<string>,
  incoming: GlossaryMap,
  options?: { lockIncoming?: boolean; overrideLocked?: boolean }
): MergeGlossaryResult {
  let addedCount = 0;
  let updatedCount = 0;
  const lockIncoming = options?.lockIncoming ?? false;
  const overrideLocked = options?.overrideLocked ?? false;

  for (const [rawTerm, rawTrans] of Object.entries(incoming)) {
    if (typeof rawTrans !== 'string') continue;
    const normalized = normalizeGlossaryEntry(rawTerm, rawTrans);
    if (!normalized) continue;
    const [term, trans] = normalized;

    const isLocked = lockedTerms.has(term);
    if (isLocked && !overrideLocked) {
      continue;
    }

    const existing = target[term];
    if (existing === undefined) {
      target[term] = trans;
      addedCount++;
    } else if (existing !== trans) {
      target[term] = trans;
      updatedCount++;
    }

    if (lockIncoming) {
      lockedTerms.add(term);
    }
  }

  return {
    addedCount,
    updatedCount,
    changed: addedCount > 0 || updatedCount > 0 || lockIncoming
  };
}

/**
 * Selects the most relevant glossary entries for a chunk prompt so prompt size stays compact within 8K num_ctx.
 */
export function selectPromptGlossary(
  glossary: GlossaryMap,
  lockedTerms: ReadonlySet<string>,
  chunkText: string,
  maxEntries = 60
): GlossaryMap {
  const entries = Object.entries(glossary);
  if (entries.length === 0) return {};

  const scored: Array<{ term: string; trans: string; score: number }> = [];

  for (let i = 0; i < entries.length; i++) {
    const [term, trans] = entries[i];
    const inChunk = chunkText.includes(term);
    const locked = lockedTerms.has(term);

    let score = 0;
    if (locked && inChunk) score = 4000;
    else if (inChunk) score = 3000;
    else if (locked) score = 2000;
    else score = 1000 + i; // Prefer more recently added terms as tie-breaker

    scored.push({ term, trans, score });
  }

  scored.sort((a, b) => b.score - a.score);

  const selected: GlossaryMap = {};
  for (const item of scored.slice(0, maxEntries)) {
    selected[item.term] = item.trans;
  }
  return selected;
}

const ABBREVIATIONS_PLACEHOLDER = [
  [/\b(Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e|No|Fig|Vol)\./gi, '$1<DOT>']
] as const;

/**
 * Extracts the last 2-3 translated English sentences to maintain pronoun, tense, and tone continuity.
 */
export function extractTrailingSentences(translatedText: string, count = 3): string[] {
  const cleaned = translatedText
    .replace(/^@@[a-zA-Z0-9_-]+@@\s*$/gm, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return [];

  let masked = cleaned;
  for (const [pattern, replacement] of ABBREVIATIONS_PLACEHOLDER) {
    masked = masked.replace(pattern, replacement);
  }

  const rawSentences = masked
    .split(/(?<=[.!?]["'”’)]?)\s+/)
    .map((s) => s.replace(/<DOT>/g, '.').trim())
    .filter((s) => s.length > 0);

  if (rawSentences.length === 0) {
    return [cleaned.slice(-280)];
  }

  return rawSentences.slice(-Math.max(1, Math.min(count, 4)));
}
