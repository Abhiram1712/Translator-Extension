import type { DocumentBlockInput, DocumentChunk } from '../types.js';
import { estimateTokens } from './tokenizer.js';

export interface ChunkerOptions {
  /** Target chunk token budget (default 1850, within 1500-2200 range). */
  targetTokens?: number;
  /** Minimum soft fill before flushing on paragraph boundary (default 1500). */
  minTokens?: number;
  /** Hard upper bound per chunk (default 2200). */
  maxTokens?: number;
}

const HEADING_REGEX = /^(#{1,6}\s+.+|第[一二三四五六七八九十百千万0-9]+[章节篇部卷回].*)$/;
const SENTENCE_SPLIT_REGEX = /(?<=[。！？；.!?\n])\s*/;

function normalizeChunkBounds(options?: ChunkerOptions): {
  targetTokens: number;
  minTokens: number;
  maxTokens: number;
} {
  const maxTokens = Math.min(Math.max(options?.maxTokens ?? 2200, 800), 2600);
  const targetTokens = Math.min(Math.max(options?.targetTokens ?? 1850, 800), maxTokens);
  const minTokens = Math.min(Math.max(options?.minTokens ?? 1500, 400), targetTokens);
  return { targetTokens, minTokens, maxTokens };
}

function splitOversizedParagraph(paragraph: string, maxTokens: number): string[] {
  if (estimateTokens(paragraph) <= maxTokens) {
    return [paragraph];
  }

  const sentences = paragraph
    .split(SENTENCE_SPLIT_REGEX)
    .map((s) => s.trim())
    .filter(Boolean);

  if (sentences.length <= 1) {
    // Hard slice by characters when a single unpunctuated block exceeds maxTokens
    const approxChars = Math.max(400, Math.floor(maxTokens * 1.1));
    const slices: string[] = [];
    for (let i = 0; i < paragraph.length; i += approxChars) {
      slices.push(paragraph.slice(i, i + approxChars));
    }
    return slices;
  }

  const result: string[] = [];
  let current = '';

  for (const sentence of sentences) {
    if (estimateTokens(sentence) > maxTokens) {
      if (current) {
        result.push(current);
        current = '';
      }
      result.push(...splitOversizedParagraph(sentence, maxTokens));
      continue;
    }

    const candidate = current ? `${current} ${sentence}` : sentence;
    if (estimateTokens(candidate) > maxTokens && current) {
      result.push(current);
      current = sentence;
    } else {
      current = candidate;
    }
  }

  if (current) {
    result.push(current);
  }
  return result;
}

/**
 * Splits plain text / Markdown Chinese documents on heading and paragraph boundaries
 * into chunks of ~1,500–2,200 tokens so every request stays safely inside 8192 num_ctx.
 */
export function splitTextIntoChunks(rawText: string, options?: ChunkerOptions): DocumentChunk[] {
  const normalized = rawText.replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];

  const { targetTokens, minTokens, maxTokens } = normalizeChunkBounds(options);

  // Split by blank lines first, then isolate Markdown / Chinese chapter headings on their own paragraphs
  const rawParagraphs = normalized
    .split(/\n{2,}/)
    .flatMap((block) => {
      const lines = block.split('\n');
      const grouped: string[] = [];
      let buffer: string[] = [];

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (HEADING_REGEX.test(trimmed)) {
          if (buffer.length > 0) {
            grouped.push(buffer.join('\n'));
            buffer = [];
          }
          grouped.push(trimmed);
        } else {
          buffer.push(line);
        }
      }
      if (buffer.length > 0) {
        grouped.push(buffer.join('\n'));
      }
      return grouped;
    })
    .flatMap((p) => splitOversizedParagraph(p, maxTokens));

  const chunks: DocumentChunk[] = [];
  let currentParagraphs: string[] = [];
  let currentTokens = 0;

  const flush = () => {
    if (currentParagraphs.length === 0) return;
    const text = currentParagraphs.join('\n\n');
    chunks.push({
      index: chunks.length,
      sourceText: text,
      displaySourceText: text,
      estimatedTokens: estimateTokens(text),
      status: 'pending'
    });
    currentParagraphs = [];
    currentTokens = 0;
  };

  for (let i = 0; i < rawParagraphs.length; i++) {
    const para = rawParagraphs[i];
    const paraTokens = estimateTokens(para);
    const isHeading = HEADING_REGEX.test(para.trim());

    // Start a fresh chunk before a heading if current chunk already meets minTokens
    if (isHeading && currentParagraphs.length > 0 && currentTokens >= minTokens) {
      flush();
    }

    const projected = currentTokens + (currentParagraphs.length > 0 ? 2 : 0) + paraTokens;

    if (projected > maxTokens && currentParagraphs.length > 0) {
      // Avoid leaving a trailing heading alone at the end of the previous chunk
      const lastPara = currentParagraphs[currentParagraphs.length - 1];
      if (currentParagraphs.length > 1 && HEADING_REGEX.test(lastPara.trim())) {
        currentParagraphs.pop();
        flush();
        currentParagraphs = [lastPara, para];
        currentTokens = estimateTokens(`${lastPara}\n\n${para}`);
      } else {
        flush();
        currentParagraphs = [para];
        currentTokens = paraTokens;
      }
      continue;
    }

    currentParagraphs.push(para);
    currentTokens = projected;

    // If we reached targetTokens (and this isn't an orphaned heading), flush cleanly
    if (currentTokens >= targetTokens && !isHeading) {
      flush();
    }
  }

  flush();
  return chunks;
}

/**
 * Splits structured webpage DOM blocks into chunks preserving exact @@blockId@@ markers
 * for 1:1 in-place DOM replacement.
 */
export function splitBlocksIntoChunks(
  blocks: DocumentBlockInput[],
  options?: ChunkerOptions
): DocumentChunk[] {
  const cleanBlocks = blocks.filter((b) => b.text.trim().length > 0);
  if (cleanBlocks.length === 0) return [];

  const { targetTokens, minTokens, maxTokens } = normalizeChunkBounds(options);
  const chunks: DocumentChunk[] = [];

  let currentBlocks: DocumentBlockInput[] = [];
  let currentTokens = 0;

  const flush = () => {
    if (currentBlocks.length === 0) return;
    const sourceText = currentBlocks.map((b) => `@@${b.id}@@\n${b.text.trim()}`).join('\n\n');
    const displaySourceText = currentBlocks.map((b) => b.text.trim()).join('\n\n');
    chunks.push({
      index: chunks.length,
      sourceText,
      displaySourceText,
      estimatedTokens: estimateTokens(sourceText),
      blockIds: currentBlocks.map((b) => b.id),
      status: 'pending'
    });
    currentBlocks = [];
    currentTokens = 0;
  };

  for (const block of cleanBlocks) {
    const markerLine = `@@${block.id}@@\n${block.text.trim()}`;
    const blockTokens = estimateTokens(markerLine);
    const isHeading = /^h[1-6]$/i.test(block.tag);

    if (isHeading && currentBlocks.length > 0 && currentTokens >= minTokens) {
      flush();
    }

    const projected = currentTokens + (currentBlocks.length > 0 ? 2 : 0) + blockTokens;
    if (projected > maxTokens && currentBlocks.length > 0) {
      const lastBlock = currentBlocks[currentBlocks.length - 1];
      if (currentBlocks.length > 1 && /^h[1-6]$/i.test(lastBlock.tag)) {
        currentBlocks.pop();
        flush();
        currentBlocks = [lastBlock, block];
        currentTokens = estimateTokens(
          `@@${lastBlock.id}@@\n${lastBlock.text.trim()}\n\n${markerLine}`
        );
      } else {
        flush();
        currentBlocks = [block];
        currentTokens = blockTokens;
      }
      continue;
    }

    currentBlocks.push(block);
    currentTokens = projected;

    if (currentTokens >= targetTokens && !isHeading) {
      flush();
    }
  }

  flush();
  return chunks;
}
