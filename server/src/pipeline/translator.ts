import crypto from 'node:crypto';
import type { ServerConfig } from '../config.js';
import type {
  DocumentBlockInput,
  GlossaryMap,
  JobStatus,
  LLMClient,
  LLMProviderType,
  TranslateBatchRequest,
  TranslateDocumentRequest,
  TranslateTextRequest,
  TranslatedBlock,
  TranslationJob,
  TranslationTone
} from '../types.js';
import { TranslationCache, buildCacheKey, hashText } from '../cache/cache.js';
import { TransientLLMError } from '../llm/retry.js';
import { splitBlocksIntoChunks, splitTextIntoChunks } from './chunker.js';
import {
  extractTrailingSentences,
  mergeGlossary,
  selectPromptGlossary
} from './glossary.js';
import {
  BatchLineStreamParser,
  buildChunkTranslationMessages,
  buildLiveBatchMessages,
  buildPolishPassMessages,
  buildTextTranslationMessages,
  parseChunkModelOutput,
  parseTranslatedBlocks,
  resolveTranslationTone,
  stripBlockMarkers
} from './prompts.js';
import { estimateTokens } from './tokenizer.js';

class RateLimitedQueue {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  private readonly maxConcurrent: number;
  private readonly cooldownMs: number;
  private lastDispatchAt = 0;
  private backoffUntil = 0;

  constructor(maxConcurrent: number, cooldownMs = 0) {
    this.maxConcurrent = Math.max(1, maxConcurrent);
    this.cooldownMs = Math.max(0, cooldownMs);
  }

  private async waitTurn(signal?: AbortSignal): Promise<void> {
    if (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
          return;
        }
        const onAbort = () => {
          const idx = this.queue.indexOf(entry);
          if (idx !== -1) this.queue.splice(idx, 1);
          reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        };
        const entry = () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        this.queue.push(entry);
      });
    }

    const now = Date.now();
    const earliestNext = Math.max(this.lastDispatchAt + this.cooldownMs, this.backoffUntil);
    if (earliestNext > now) {
      const waitMs = earliestNext - now;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, waitMs);
        const onAbort = () => {
          clearTimeout(timer);
          reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    this.lastDispatchAt = Date.now();
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await this.waitTurn(signal);
    this.active++;
    try {
      return await fn();
    } catch (err) {
      if (err instanceof TransientLLMError && err.statusCode === 429) {
        this.backoffUntil = Math.max(this.backoffUntil, Date.now() + 2500);
      }
      throw err;
    } finally {
      this.active--;
      const next = this.queue.shift();
      next?.();
    }
  }
}

interface InternalJobState {
  job: TranslationJob;
  lockedSet: Set<string>;
  tone: TranslationTone;
  polishPass: boolean;
  llmApiKey?: string;
  abortController: AbortController;
  blockMap: Map<string, DocumentBlockInput>;
}

export class TranslationService {
  private readonly config: ServerConfig;
  private readonly llm: LLMClient;
  private readonly cache: TranslationCache;
  private readonly limiter: RateLimitedQueue;
  private readonly jobs = new Map<string, InternalJobState>();

  constructor(config: ServerConfig, llm: LLMClient, cache: TranslationCache) {
    this.config = config;
    this.llm = llm;
    this.cache = cache;
    this.limiter = new RateLimitedQueue(config.llmConcurrency, config.rateLimitCooldownMs);
  }

  private getEffectiveGlossary(jobId?: string, extraGlossary?: GlossaryMap): {
    glossary: GlossaryMap;
    glossaryVersion: number;
  } {
    const merged: GlossaryMap = {};
    let version = 0;

    if (jobId) {
      const state = this.jobs.get(jobId);
      if (state) {
        Object.assign(merged, state.job.glossary);
        version = state.job.glossaryVersion;
      }
    }

    if (extraGlossary) {
      for (const [k, v] of Object.entries(extraGlossary)) {
        if (typeof v === 'string' && k.trim() && v.trim()) {
          merged[k.trim()] = v.trim();
        }
      }
      version = version || 1;
    }

    return { glossary: merged, glossaryVersion: version };
  }

  async translateText(
    request: TranslateTextRequest,
    options?: {
      onDelta?: (delta: string, phase: 'draft' | 'polish') => void;
      onPhase?: (phase: 'draft' | 'polish') => void;
      signal?: AbortSignal;
    }
  ): Promise<{
    translation: string;
    tone: TranslationTone;
    polishPass: boolean;
    model: string;
    cached: boolean;
    durationMs: number;
  }> {
    const started = Date.now();
    const model = request.model?.trim() || this.config.defaultModel;
    const tone = resolveTranslationTone(request.tone, request.style);
    const polishPass = Boolean(request.polishPass);
    const text = request.text.trim();
    const { glossary, glossaryVersion } = this.getEffectiveGlossary(request.jobId, request.glossary);
    const promptGlossary = selectPromptGlossary(glossary, new Set(), text, 30);

    const chunkHash = hashText(text);
    const glossaryDigest = hashText(JSON.stringify(promptGlossary));
    const cacheKey = buildCacheKey({
      kind: 'text',
      model,
      tone,
      polishPass,
      chunkHash,
      glossaryVersion,
      prevContextHash: hashText(`${request.context ?? ''}::${glossaryDigest}`)
    });

    const cached = this.cache.get(cacheKey);
    if (cached) {
      const finalPhase = polishPass ? 'polish' : 'draft';
      options?.onPhase?.(finalPhase);
      if (options?.onDelta) {
        options.onDelta(cached.translation, finalPhase);
      }
      return {
        translation: cached.translation,
        tone,
        polishPass,
        model,
        cached: true,
        durationMs: Date.now() - started
      };
    }

    const messages = buildTextTranslationMessages({
      text,
      tone,
      glossary: promptGlossary,
      context: request.context
    });

    options?.onPhase?.('draft');
    const draftTranslation = await this.limiter.run(async () => {
      const chatOpts = {
        model,
        messages,
        numCtx: this.config.numCtx,
        maxPredictTokens: Math.min(this.config.maxPredictTokens, 2048),
        temperature: this.config.temperature,
        minimalThinking: !polishPass,
        baseUrl: request.llmBaseUrl,
        provider: request.llmProvider,
        apiKey: request.llmApiKey,
        signal: options?.signal
      };

      if (options?.onDelta) {
        return this.llm.chatStream(chatOpts, (delta) => options.onDelta?.(delta, 'draft'));
      }
      return this.llm.chat(chatOpts);
    }, options?.signal);

    let finalTranslation = draftTranslation.trim();

    if (polishPass && finalTranslation) {
      options?.onPhase?.('polish');
      const polishMessages = buildPolishPassMessages({
        draftEnglish: finalTranslation,
        tone,
        glossary: promptGlossary
      });

      const polished = await this.limiter.run(async () => {
        const polishOpts = {
          model,
          messages: polishMessages,
          numCtx: this.config.numCtx,
          maxPredictTokens: Math.min(this.config.maxPredictTokens, 2048),
          temperature: Math.min(this.config.temperature, 0.2),
          baseUrl: request.llmBaseUrl,
          provider: request.llmProvider,
          apiKey: request.llmApiKey,
          signal: options?.signal
        };

        if (options?.onDelta) {
          return this.llm.chatStream(polishOpts, (delta) => options.onDelta?.(delta, 'polish'));
        }
        return this.llm.chat(polishOpts);
      }, options?.signal);

      if (polished.trim()) {
        finalTranslation = polished.trim();
      }
    }

    this.cache.set(cacheKey, {
      translation: finalTranslation,
      model,
      tone,
      polishPass,
      glossaryVersion,
      chunkHash,
      createdAt: Date.now()
    });

    return {
      translation: finalTranslation,
      tone,
      polishPass,
      model,
      cached: false,
      durationMs: Date.now() - started
    };
  }

  /**
   * Fast live-webpage batch translation: skips glossary extraction and polishPass,
   * serves cached blocks at 0 ms, and streams remaining blocks incrementally via NDJSON SSE.
   */
  async translateBatchStream(
    request: TranslateBatchRequest,
    callbacks: {
      onBlock: (block: { id: string; translation: string; cached: boolean }) => void;
      signal?: AbortSignal;
    }
  ): Promise<{
    totalBlocks: number;
    translatedCount: number;
    cachedCount: number;
    tone: TranslationTone;
    model: string;
    durationMs: number;
  }> {
    const started = Date.now();
    const model = request.model?.trim() || this.config.defaultModel;
    const tone = resolveTranslationTone(request.tone, request.style);
    const cleanBlocks = (request.blocks ?? [])
      .map((b) => ({ id: String(b.id).trim(), text: String(b.text ?? '').trim() }))
      .filter((b) => b.id && b.text);

    let cachedCount = 0;
    let translatedCount = 0;
    const uncached: Array<{ id: string; text: string; cacheKey: string; chunkHash: string }> = [];

    for (const block of cleanBlocks) {
      const chunkHash = hashText(block.text);
      const cacheKey = buildCacheKey({
        kind: 'block',
        model,
        tone,
        polishPass: false,
        chunkHash,
        glossaryVersion: 0
      });
      const cached = this.cache.get(cacheKey);
      if (cached) {
        cachedCount++;
        translatedCount++;
        callbacks.onBlock({ id: block.id, translation: cached.translation, cached: true });
      } else {
        uncached.push({ ...block, cacheKey, chunkHash });
      }
    }

    if (uncached.length > 0) {
      const uncachedById = new Map(uncached.map((b) => [b.id, b]));
      const messages = buildLiveBatchMessages({
        blocks: uncached.map((b) => ({ id: b.id, text: b.text })),
        tone
      });

      const parser = new BatchLineStreamParser();
      const emitParsed = (items: Array<{ id: string; translation: string }>) => {
        for (const item of items) {
          const meta = uncachedById.get(item.id);
          if (!meta) continue;
          translatedCount++;
          this.cache.set(meta.cacheKey, {
            translation: item.translation,
            model,
            tone,
            polishPass: false,
            glossaryVersion: 0,
            chunkHash: meta.chunkHash,
            createdAt: Date.now()
          });
          callbacks.onBlock({ id: item.id, translation: item.translation, cached: false });
        }
      };

      await this.limiter.run(
        () =>
          this.llm.chatStream(
            {
              model,
              messages,
              numCtx: this.config.numCtx,
              maxPredictTokens: Math.min(this.config.maxPredictTokens, 3600),
              temperature: this.config.temperature,
              minimalThinking: true,
              baseUrl: request.llmBaseUrl,
              provider: request.llmProvider,
              apiKey: request.llmApiKey,
              signal: callbacks.signal
            },
            (delta) => {
              emitParsed(parser.push(delta));
            }
          ),
        callbacks.signal
      );

      emitParsed(parser.flush());
    }

    return {
      totalBlocks: cleanBlocks.length,
      translatedCount,
      cachedCount,
      tone,
      model,
      durationMs: Date.now() - started
    };
  }

  startDocumentJob(request: TranslateDocumentRequest): TranslationJob {
    const jobId = crypto.randomUUID();
    const model = request.model?.trim() || this.config.defaultModel;
    const tone = resolveTranslationTone(request.tone, request.style);
    const polishPass = Boolean(request.polishPass);

    const targetTokens = Math.min(
      Math.max(request.chunkTargetTokens ?? this.config.defaultChunkTargetTokens, this.config.minChunkTokens),
      this.config.maxChunkTokens
    );

    const hasBlocks = Array.isArray(request.blocks) && request.blocks.length > 0;
    const chunks = hasBlocks
      ? splitBlocksIntoChunks(request.blocks!, {
          targetTokens,
          minTokens: this.config.minChunkTokens,
          maxTokens: this.config.maxChunkTokens
        })
      : splitTextIntoChunks(request.text ?? '', {
          targetTokens,
          minTokens: this.config.minChunkTokens,
          maxTokens: this.config.maxChunkTokens
        });

    const lockedSet = new Set<string>(request.lockedTerms ?? []);
    const glossary: GlossaryMap = {};
    if (request.glossary) {
      mergeGlossary(glossary, lockedSet, request.glossary, {
        lockIncoming: (request.lockedTerms?.length ?? 0) === 0,
        overrideLocked: true
      });
    }

    const estimatedTokens = chunks.reduce((sum, c) => sum + c.estimatedTokens, 0);
    const blockMap = new Map<string, DocumentBlockInput>();
    if (hasBlocks) {
      for (const b of request.blocks!) {
        blockMap.set(b.id, b);
      }
    }

    const now = Date.now();
    const job: TranslationJob = {
      jobId,
      title: request.title?.trim() || 'Untitled Document',
      url: request.url,
      model,
      tone,
      polishPass,
      llmBaseUrl: request.llmBaseUrl,
      llmProvider: request.llmProvider,
      status: chunks.length === 0 ? 'completed' : 'queued',
      createdAt: now,
      updatedAt: now,
      completedAt: chunks.length === 0 ? now : undefined,
      totalChunks: chunks.length,
      completedChunks: 0,
      progress: chunks.length === 0 ? 100 : 0,
      estimatedTokens,
      glossary,
      lockedTerms: Array.from(lockedSet),
      glossaryVersion: Object.keys(glossary).length > 0 ? 1 : 0,
      lastTranslatedSentences: [],
      chunks,
      sourceBlocks: hasBlocks ? request.blocks : undefined,
      translatedBlocks: [],
      partialOutput: ''
    };

    const state: InternalJobState = {
      job,
      lockedSet,
      tone,
      polishPass,
      llmApiKey: request.llmApiKey,
      abortController: new AbortController(),
      blockMap
    };

    this.jobs.set(jobId, state);

    if (chunks.length > 0) {
      void this.processDocumentJob(state);
    }

    return this.clonePublicJob(job);
  }

  private async processDocumentJob(state: InternalJobState): Promise<void> {
    const { job, lockedSet, tone, polishPass, llmApiKey, abortController, blockMap } = state;
    job.status = 'running';
    job.updatedAt = Date.now();

    const translatedParts: string[] = [];
    const translatedBlocksAccum: TranslatedBlock[] = [];

    try {
      for (const chunk of job.chunks) {
        if (abortController.signal.aborted || (job.status as JobStatus) === 'cancelled') {
          job.status = 'cancelled';
          job.updatedAt = Date.now();
          return;
        }

        chunk.status = 'running';
        job.updatedAt = Date.now();
        const chunkStarted = Date.now();

        const hasBlockMarkers = Boolean(chunk.blockIds && chunk.blockIds.length > 0);
        const activeGlossary = selectPromptGlossary(
          job.glossary,
          lockedSet,
          chunk.displaySourceText,
          60
        );
        const prevSentences = [...job.lastTranslatedSentences];
        const prevContextHash = hashText(
          `${prevSentences.join(' ')}::${JSON.stringify(activeGlossary)}`
        );
        const chunkHash = hashText(chunk.sourceText);

        const cacheKey = buildCacheKey({
          kind: 'chunk',
          model: job.model,
          tone,
          polishPass,
          chunkHash,
          glossaryVersion: job.glossaryVersion,
          prevContextHash
        });

        let cleanTranslation = '';
        let extractedGlossary: GlossaryMap = {};
        let fromCache = false;

        const cached = this.cache.get(cacheKey);
        if (cached) {
          cleanTranslation = cached.translation;
          extractedGlossary = cached.extractedGlossary ?? {};
          fromCache = true;
        } else {
          const messages = buildChunkTranslationMessages({
            chunkText: chunk.sourceText,
            chunkIndex: chunk.index,
            totalChunks: job.totalChunks,
            hasBlockMarkers,
            glossary: activeGlossary,
            previousSentences: prevSentences,
            tone,
            title: job.title
          });

          const rawResponse = await this.limiter.run(() =>
            this.llm.chat({
              model: job.model,
              messages,
              numCtx: this.config.numCtx,
              maxPredictTokens: this.config.maxPredictTokens,
              temperature: this.config.temperature,
              baseUrl: job.llmBaseUrl,
              provider: job.llmProvider as LLMProviderType | undefined,
              apiKey: llmApiKey,
              signal: abortController.signal
            })
          );

          const parsed = parseChunkModelOutput(rawResponse);
          cleanTranslation = parsed.translation;
          extractedGlossary = parsed.extractedGlossary;

          // Optional second pass: English-only editing pass to smooth grammar, word choice, and cadence
          if (polishPass && cleanTranslation.trim()) {
            const polishMessages = buildPolishPassMessages({
              draftEnglish: cleanTranslation,
              tone,
              hasBlockMarkers,
              glossary: { ...activeGlossary, ...extractedGlossary },
              previousSentences: prevSentences
            });

            const polished = await this.limiter.run(() =>
              this.llm.chat({
                model: job.model,
                messages: polishMessages,
                numCtx: this.config.numCtx,
                maxPredictTokens: this.config.maxPredictTokens,
                temperature: Math.min(this.config.temperature, 0.2),
                baseUrl: job.llmBaseUrl,
                provider: job.llmProvider as LLMProviderType | undefined,
                apiKey: llmApiKey,
                signal: abortController.signal
              })
            );

            const polishedTrimmed = polished.trim();
            if (polishedTrimmed) {
              if (hasBlockMarkers && chunk.blockIds) {
                // Ensure every DOM block marker survives polish pass; fall back to draft for any missing block
                const allMarkersPresent = chunk.blockIds.every((id) =>
                  new RegExp(`^@@${id}@@\\s*$`, 'm').test(polishedTrimmed)
                );
                if (allMarkersPresent) {
                  cleanTranslation = polishedTrimmed;
                } else {
                  const sourceSlice = chunk.blockIds
                    .map((id) => blockMap.get(id))
                    .filter((b): b is DocumentBlockInput => Boolean(b));
                  const draftAligned = parseTranslatedBlocks(cleanTranslation, sourceSlice);
                  const polishAligned = parseTranslatedBlocks(polishedTrimmed, sourceSlice);
                  cleanTranslation = sourceSlice
                    .map((b, idx) => {
                      const pText = polishAligned[idx]?.translation.trim();
                      const dText = draftAligned[idx]?.translation.trim();
                      return `@@${b.id}@@\n${pText || dText || ''}`;
                    })
                    .join('\n\n');
                }
              } else {
                cleanTranslation = polishedTrimmed;
              }
            }
          }

          this.cache.set(cacheKey, {
            translation: cleanTranslation,
            extractedGlossary,
            model: job.model,
            tone,
            polishPass,
            glossaryVersion: job.glossaryVersion,
            chunkHash,
            createdAt: Date.now()
          });
        }

        // Merge newly extracted terms (never overriding user-locked terms)
        if (Object.keys(extractedGlossary).length > 0) {
          const merged = mergeGlossary(job.glossary, lockedSet, extractedGlossary, {
            lockIncoming: false,
            overrideLocked: false
          });
          if (merged.changed) {
            job.glossaryVersion++;
          }
        }

        // Align DOM blocks if present, and build clean partial output
        if (hasBlockMarkers && chunk.blockIds) {
          const sourceSlice = chunk.blockIds
            .map((id) => blockMap.get(id))
            .filter((b): b is DocumentBlockInput => Boolean(b));
          const aligned = parseTranslatedBlocks(cleanTranslation, sourceSlice);
          translatedBlocksAccum.push(...aligned);
          job.translatedBlocks = [...translatedBlocksAccum];
          const cleanChunkText = aligned.map((b) => b.translation).filter(Boolean).join('\n\n');
          chunk.translatedText = cleanChunkText;
          translatedParts.push(cleanChunkText);
          job.lastTranslatedSentences = extractTrailingSentences(cleanChunkText, 3);
        } else {
          const cleanChunkText = stripBlockMarkers(cleanTranslation);
          chunk.translatedText = cleanChunkText;
          translatedParts.push(cleanChunkText);
          job.lastTranslatedSentences = extractTrailingSentences(cleanChunkText, 3);
        }

        chunk.status = 'completed';
        chunk.cached = fromCache;
        chunk.durationMs = Date.now() - chunkStarted;

        job.completedChunks++;
        job.progress = Math.round((job.completedChunks / job.totalChunks) * 100);
        job.partialOutput = translatedParts.join('\n\n');
        job.lockedTerms = Array.from(lockedSet);
        job.updatedAt = Date.now();
      }

      job.status = 'completed';
      job.progress = 100;
      job.completedAt = Date.now();
      job.updatedAt = job.completedAt;
    } catch (err) {
      if (abortController.signal.aborted || (job.status as JobStatus) === 'cancelled') {
        job.status = 'cancelled';
        job.updatedAt = Date.now();
        return;
      }

      const message = err instanceof Error ? err.message : 'Document translation failed';
      const failedChunk = job.chunks.find((c) => c.status === 'running');
      if (failedChunk) {
        failedChunk.status = 'failed';
        failedChunk.error = message;
      }
      job.status = 'failed';
      job.error = message;
      job.updatedAt = Date.now();
    }
  }

  getJob(jobId: string): TranslationJob | undefined {
    const state = this.jobs.get(jobId);
    if (!state) return undefined;
    return this.clonePublicJob(state.job);
  }

  cancelJob(jobId: string): TranslationJob | undefined {
    const state = this.jobs.get(jobId);
    if (!state) return undefined;
    if (state.job.status === 'queued' || state.job.status === 'running') {
      state.job.status = 'cancelled';
      state.job.updatedAt = Date.now();
      state.abortController.abort(new DOMException('Cancelled by user', 'AbortError'));
    }
    return this.clonePublicJob(state.job);
  }

  getOrCreateSessionGlossary(jobId: string): {
    jobId: string;
    glossary: GlossaryMap;
    lockedTerms: string[];
    version: number;
  } {
    let state = this.jobs.get(jobId);
    if (!state) {
      // Allow standalone session glossary (e.g. jobId = "default") before any document is translated
      const now = Date.now();
      const job: TranslationJob = {
        jobId,
        title: 'Session Glossary',
        model: this.config.defaultModel,
        tone: 'natural',
        polishPass: false,
        status: 'completed',
        createdAt: now,
        updatedAt: now,
        totalChunks: 0,
        completedChunks: 0,
        progress: 100,
        estimatedTokens: 0,
        glossary: {},
        lockedTerms: [],
        glossaryVersion: 0,
        lastTranslatedSentences: [],
        chunks: [],
        translatedBlocks: [],
        partialOutput: ''
      };
      state = {
        job,
        lockedSet: new Set(),
        tone: 'natural',
        polishPass: false,
        abortController: new AbortController(),
        blockMap: new Map()
      };
      this.jobs.set(jobId, state);
    }

    return {
      jobId: state.job.jobId,
      glossary: { ...state.job.glossary },
      lockedTerms: Array.from(state.lockedSet),
      version: state.job.glossaryVersion
    };
  }

  updateGlossary(params: {
    jobId: string;
    term?: string;
    translation?: string;
    entries?: GlossaryMap;
    locked?: boolean;
    remove?: boolean;
  }): {
    jobId: string;
    glossary: GlossaryMap;
    lockedTerms: string[];
    version: number;
  } {
    this.getOrCreateSessionGlossary(params.jobId);
    const state = this.jobs.get(params.jobId)!;

    let changed = false;

    if (params.remove && params.term) {
      const term = params.term.trim();
      if (term in state.job.glossary || state.lockedSet.has(term)) {
        delete state.job.glossary[term];
        state.lockedSet.delete(term);
        changed = true;
      }
    } else {
      const incoming: GlossaryMap = { ...(params.entries ?? {}) };
      if (params.term && params.translation !== undefined) {
        incoming[params.term] = params.translation;
      }
      const lock = params.locked ?? true;

      // Support locking an existing term even if translation string didn't change
      if (params.term && params.term.trim() in state.job.glossary && params.locked !== undefined) {
        const cleanTerm = params.term.trim();
        if (params.locked && !state.lockedSet.has(cleanTerm)) {
          state.lockedSet.add(cleanTerm);
          changed = true;
        } else if (!params.locked && state.lockedSet.has(cleanTerm)) {
          state.lockedSet.delete(cleanTerm);
          changed = true;
        }
      }

      if (Object.keys(incoming).length > 0) {
        const res = mergeGlossary(state.job.glossary, state.lockedSet, incoming, {
          lockIncoming: lock,
          overrideLocked: true
        });
        if (res.changed) changed = true;
      }
    }

    if (changed) {
      state.job.glossaryVersion++;
      state.job.lockedTerms = Array.from(state.lockedSet);
      state.job.updatedAt = Date.now();
    }

    return {
      jobId: state.job.jobId,
      glossary: { ...state.job.glossary },
      lockedTerms: Array.from(state.lockedSet),
      version: state.job.glossaryVersion
    };
  }

  estimateDocumentTokens(text: string): number {
    return estimateTokens(text);
  }

  private clonePublicJob(job: TranslationJob): TranslationJob {
    return {
      ...job,
      glossary: { ...job.glossary },
      lockedTerms: [...job.lockedTerms],
      lastTranslatedSentences: [...job.lastTranslatedSentences],
      chunks: job.chunks.map((c) => ({ ...c })),
      translatedBlocks: job.translatedBlocks.map((b) => ({ ...b }))
    };
  }
}
