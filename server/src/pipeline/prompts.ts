import type {
  BatchBlockInput,
  ChatMessage,
  DocumentBlockInput,
  GlossaryMap,
  TranslatedBlock,
  TranslationTone
} from '../types.js';

export type { TranslationTone };

const TONE_INSTRUCTIONS: Record<TranslationTone, string> = {
  natural: [
    'Tone: NATURAL & IDIOMATIC ENGLISH.',
    'Write like a skilled native English editor: break up long, comma-spliced Chinese run-on sentences (流水句), shift passive or topic-comment constructions into active, crisp English phrasing, and render idioms (成语) by meaning rather than word-for-word.'
  ].join(' '),
  formal: [
    'Tone: FORMAL & EDITORIAL ENGLISH.',
    'Rewrite into polished, authoritative, publication-grade English suitable for executive briefs, essays, and formal reports. Elevate word choice and transitions smoothly while staying concise and clear—never stiff or bureaucratic.'
  ].join(' '),
  technical: [
    'Tone: TECHNICAL & PRECISION ENGLISH.',
    'Rewrite into clear, direct engineering and domain-standard English. Restructure convoluted Chinese technical clauses into crisp specifications, and preserve code identifiers, APIs, CLI flags, units, formulas, and numbers verbatim.'
  ].join(' '),
  faithful: [
    'Tone: FAITHFUL YET FLUENT ENGLISH.',
    'Stay close to the original Chinese sentence structure, emphasis, and rhetorical nuance without adding flourishes, while still eliminating broken literalism, awkward calques, and ungrammatical translationese.'
  ].join(' ')
};

export function resolveTranslationTone(
  tone?: string,
  legacyStyle?: string
): TranslationTone {
  const candidate = (tone ?? legacyStyle ?? 'natural').toLowerCase().trim();
  if (candidate === 'formal') return 'formal';
  if (candidate === 'technical') return 'technical';
  if (candidate === 'faithful' || candidate === 'literal') return 'faithful';
  return 'natural';
}

function formatGlossarySection(glossary: GlossaryMap): string {
  const entries = Object.entries(glossary);
  if (entries.length === 0) return 'None established yet.';
  return entries.map(([zh, en]) => `- ${zh} => ${en}`).join('\n');
}

export function buildTextTranslationMessages(params: {
  text: string;
  tone?: TranslationTone;
  glossary?: GlossaryMap;
  context?: string;
}): ChatMessage[] {
  const tone = resolveTranslationTone(params.tone);
  const parts: string[] = [
    'You are an expert Chinese-to-English translator and native English editor.',
    'Your goal is to translate AND rewrite Chinese into fluent, idiomatic English—never stiff word-for-word "translationese".',
    TONE_INSTRUCTIONS[tone],
    'Fidelity rules: Preserve 100% of facts, numbers, dates, proper nouns, negations, and speaker intent. Never omit details or invent facts.',
    'Output ONLY the final English text. Do not include commentary, notes, or Chinese explanations unless preserving a parenthetical term already present in the source.'
  ];

  if (params.glossary && Object.keys(params.glossary).length > 0) {
    parts.push(`\nActive Glossary (strictly use these English renderings):\n${formatGlossarySection(params.glossary)}`);
  }

  if (params.context?.trim()) {
    parts.push(`\nSurrounding context (for pronoun/tone continuity only—do not translate):\n${params.context.trim()}`);
  }

  return [
    { role: 'system', content: parts.join('\n') },
    { role: 'user', content: `Translate and rewrite into natural English:\n\n${params.text}` }
  ];
}

export function buildChunkTranslationMessages(params: {
  chunkText: string;
  chunkIndex: number;
  totalChunks: number;
  hasBlockMarkers: boolean;
  glossary: GlossaryMap;
  previousSentences: string[];
  tone?: TranslationTone;
  title?: string;
}): ChatMessage[] {
  const tone = resolveTranslationTone(params.tone);

  const systemLines: string[] = [
    'You are an expert Chinese-to-English document translator and native English rewriter.',
    'Translate and rewrite the Chinese source into natural, idiomatic English—restructure run-on Chinese syntax and avoid literal "translationese" or awkward calques.',
    TONE_INSTRUCTIONS[tone],
    'Strict Fidelity Rules:',
    '- Preserve 100% of facts, numbers, dates, names, technical details, and authorial intent.',
    '- Do not omit, summarize, merge away, or hallucinate any information.',
    '- Preserve Markdown headings (#, ##), lists, code blocks, and paragraph structure.'
  ];

  if (params.title) {
    systemLines.push(`Document Title: ${params.title}`);
  }

  if (params.hasBlockMarkers) {
    systemLines.push(
      'CRITICAL FORMATTING RULE: The input contains block markers like @@b0@@ on their own lines. Keep each @@id@@ marker on its own line immediately above its rewritten English block, in the exact same order, without altering the IDs.'
    );
  }

  if (Object.keys(params.glossary).length > 0) {
    systemLines.push(
      `\nActive Session Glossary (strictly maintain these exact English renderings):\n${formatGlossarySection(params.glossary)}`
    );
  }

  if (params.previousSentences.length > 0) {
    systemLines.push(
      `\nPrevious Rewritten Context (last ${params.previousSentences.length} sentences from the prior section — DO NOT repeat or re-translate them; match their tense, voice, pronouns, and narrative flow seamlessly):\n${params.previousSentences.join(' ')}`
    );
  }

  systemLines.push(
    `\nOutput Format:
1. First, output the complete rewritten English translation of the current section.
2. At the very end, on a new line, append a compact JSON map of any NEW proper nouns, character names, organization names, or technical terms introduced in this section (use {} if none) wrapped strictly in:
<GLOSSARY_JSON>{"中文词":"English Term"}</GLOSSARY_JSON>`
  );

  return [
    { role: 'system', content: systemLines.join('\n') },
    {
      role: 'user',
      content: `Translate and rewrite section ${params.chunkIndex + 1} of ${params.totalChunks}:\n\n${params.chunkText}`
    }
  ];
}

export function buildPolishPassMessages(params: {
  draftEnglish: string;
  tone: TranslationTone;
  hasBlockMarkers?: boolean;
  glossary?: GlossaryMap;
  previousSentences?: string[];
}): ChatMessage[] {
  const tone = resolveTranslationTone(params.tone);
  const systemLines: string[] = [
    'You are a senior native English copyeditor performing a fast English-only polish pass on a translated draft.',
    TONE_INSTRUCTIONS[tone],
    'Editing Rules:',
    '- Smooth awkward grammar, unnatural collocations, repetitive phrasing, and stiff sentence cadence.',
    '- Keep 100% of facts, numbers, dates, names, Markdown structure, and meaning intact—do NOT add, remove, or invent facts.',
    '- Output ONLY the polished English text with no preamble or notes.'
  ];

  if (params.hasBlockMarkers) {
    systemLines.push(
      'CRITICAL: Keep every @@id@@ marker line unchanged on its own line immediately above its corresponding block.'
    );
  }

  if (params.glossary && Object.keys(params.glossary).length > 0) {
    const lockedNames = Object.values(params.glossary).slice(0, 40).join(', ');
    systemLines.push(`Preserve these established English terms unchanged: ${lockedNames}`);
  }

  if (params.previousSentences && params.previousSentences.length > 0) {
    systemLines.push(
      `Previous context (for flow and tense continuity only—do not repeat): ${params.previousSentences.join(' ')}`
    );
  }

  return [
    { role: 'system', content: systemLines.join('\n') },
    { role: 'user', content: `Polish this English draft:\n\n${params.draftEnglish}` }
  ];
}

export interface ParsedChunkOutput {
  translation: string;
  extractedGlossary: GlossaryMap;
}

/**
 * Extracts clean translation text and optional <GLOSSARY_JSON>{...}</GLOSSARY_JSON> payload
 * from Qwen2.5 output, handling truncated closing tags or fenced JSON gracefully.
 */
export function parseChunkModelOutput(rawOutput: string): ParsedChunkOutput {
  const trimmed = rawOutput.trim();
  const openTag = '<GLOSSARY_JSON>';
  const closeTag = '</GLOSSARY_JSON>';

  const openIdx = trimmed.lastIndexOf(openTag);
  if (openIdx === -1) {
    return {
      translation: trimmed,
      extractedGlossary: {}
    };
  }

  const translation = trimmed.slice(0, openIdx).trim();
  let jsonRegion = trimmed.slice(openIdx + openTag.length);
  const closeIdx = jsonRegion.indexOf(closeTag);
  if (closeIdx !== -1) {
    jsonRegion = jsonRegion.slice(0, closeIdx);
  }

  // Strip optional markdown code fences inside the tag
  jsonRegion = jsonRegion
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  let extractedGlossary: GlossaryMap = {};
  const firstBrace = jsonRegion.indexOf('{');
  const lastBrace = jsonRegion.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const candidate = jsonRegion.slice(firstBrace, lastBrace + 1);
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const clean: GlossaryMap = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string' && k.trim() && v.trim()) {
            clean[k.trim()] = v.trim();
          }
        }
        extractedGlossary = clean;
      }
    } catch {
      // Malformed glossary JSON should never lose the translated text
    }
  }

  return {
    translation,
    extractedGlossary
  };
}

/**
 * Aligns translated text containing @@blockId@@ markers back to original DOM blocks,
 * with a deterministic paragraph fallback if the model omits any marker.
 */
export function parseTranslatedBlocks(
  translation: string,
  sourceBlocks: DocumentBlockInput[]
): TranslatedBlock[] {
  const markerRegex = /^@@([a-zA-Z0-9_-]+)@@\s*$/gm;
  const matches = Array.from(translation.matchAll(markerRegex));

  const byId = new Map<string, string>();

  if (matches.length > 0) {
    for (let i = 0; i < matches.length; i++) {
      const match = matches[i];
      const id = match[1];
      const contentStart = (match.index ?? 0) + match[0].length;
      const contentEnd = i + 1 < matches.length ? (matches[i + 1].index ?? translation.length) : translation.length;
      const body = translation.slice(contentStart, contentEnd).trim();
      if (body) {
        byId.set(id, body);
      }
    }
  }

  // Fallback paragraphs if any markers were skipped
  const cleanedWhole = translation.replace(/^@@[a-zA-Z0-9_-]+@@\s*$/gm, '').trim();
  const fallbackParagraphs = cleanedWhole
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  return sourceBlocks.map((block, index) => {
    const matched = byId.get(block.id);
    if (matched !== undefined) {
      return {
        id: block.id,
        tag: block.tag,
        original: block.text,
        translation: matched
      };
    }

    const fallback =
      fallbackParagraphs[index] ??
      (sourceBlocks.length === 1 ? cleanedWhole : '');

    return {
      id: block.id,
      tag: block.tag,
      original: block.text,
      translation: fallback
    };
  });
}

export function stripBlockMarkers(translation: string): string {
  return translation.replace(/^@@[a-zA-Z0-9_-]+@@\s*\n?/gm, '').trim();
}

/**
 * Compact, low-overhead prompt for live webpage auto-translation batches.
 * Skips glossary extraction and polish passes for Google-Translate-like latency on Gemini Flash-Lite.
 */
export function buildLiveBatchMessages(params: {
  blocks: BatchBlockInput[];
  tone?: TranslationTone;
}): ChatMessage[] {
  const tone = resolveTranslationTone(params.tone);
  const inputJson = JSON.stringify(
    params.blocks.map((b) => ({ id: b.id, text: b.text }))
  );

  const system = [
    'You are a fast Chinese-to-English webpage rewriter.',
    TONE_INSTRUCTIONS[tone],
    'Rules:',
    '- Preserve 100% of facts, numbers, names, and intent.',
    '- Rewrite stiff or run-on Chinese into crisp, natural English (no translationese).',
    '- Output ONLY NDJSON: one JSON object per line matching each input id in order: {"id":"b0","text":"..."}',
    '- Do NOT wrap in markdown code fences or add extra commentary.'
  ].join('\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: `Translate and rewrite these blocks as NDJSON lines:\n${inputJson}` }
  ];
}

export interface StreamedBatchBlock {
  id: string;
  translation: string;
}

/**
 * Incremental parser for streamed NDJSON batch lines (with fallback for JSON arrays / code fences).
 */
export class BatchLineStreamParser {
  private buffer = '';
  private rawFull = '';
  private readonly emittedIds = new Set<string>();

  push(delta: string): StreamedBatchBlock[] {
    this.buffer += delta;
    this.rawFull += delta;

    const results: StreamedBatchBlock[] = [];
    const lines = this.buffer.split(/\r?\n/);
    this.buffer = lines.pop() ?? '';

    for (const line of lines) {
      const parsed = this.tryParseObjectLine(line);
      if (parsed && !this.emittedIds.has(parsed.id)) {
        this.emittedIds.add(parsed.id);
        results.push(parsed);
      }
    }
    return results;
  }

  flush(): StreamedBatchBlock[] {
    const results: StreamedBatchBlock[] = [];
    if (this.buffer.trim()) {
      const parsed = this.tryParseObjectLine(this.buffer);
      if (parsed && !this.emittedIds.has(parsed.id)) {
        this.emittedIds.add(parsed.id);
        results.push(parsed);
      }
      this.buffer = '';
    }

    // Fallback: if the model output a pretty-printed JSON array rather than NDJSON lines
    if (this.emittedIds.size === 0 && this.rawFull.includes('[')) {
      const cleaned = this.rawFull
        .replace(/^```(?:json|jsonl)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();
      const firstBracket = cleaned.indexOf('[');
      const lastBracket = cleaned.lastIndexOf(']');
      if (firstBracket !== -1 && lastBracket > firstBracket) {
        try {
          const arr = JSON.parse(cleaned.slice(firstBracket, lastBracket + 1)) as unknown;
          if (Array.isArray(arr)) {
            for (const item of arr) {
              const normalized = this.normalizeObject(item);
              if (normalized && !this.emittedIds.has(normalized.id)) {
                this.emittedIds.add(normalized.id);
                results.push(normalized);
              }
            }
          }
        } catch {
          // Ignore malformed fallback
        }
      }
    }

    return results;
  }

  private tryParseObjectLine(rawLine: string): StreamedBatchBlock | null {
    let line = rawLine.trim();
    if (!line || line.startsWith('```') || line === '[' || line === ']') {
      return null;
    }
    if (line.endsWith(',')) {
      line = line.slice(0, -1).trim();
    }
    if (!line.startsWith('{') || !line.endsWith('}')) {
      return null;
    }
    try {
      const parsed = JSON.parse(line) as unknown;
      return this.normalizeObject(parsed);
    } catch {
      return null;
    }
  }

  private normalizeObject(item: unknown): StreamedBatchBlock | null {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === 'string' ? obj.id.trim() : '';
    const text =
      typeof obj.text === 'string'
        ? obj.text.trim()
        : typeof obj.translation === 'string'
          ? obj.translation.trim()
          : '';
    if (!id || !text) return null;
    return { id, translation: text };
  }
}
