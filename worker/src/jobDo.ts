import { LocalLLMClient } from '../../server/src/llm/provider.js';
import { splitBlocksIntoChunks, splitTextIntoChunks } from '../../server/src/pipeline/chunker.js';
import {
  extractTrailingSentences,
  mergeGlossary,
  selectPromptGlossary
} from '../../server/src/pipeline/glossary.js';
import {
  buildChunkTranslationMessages,
  buildPolishPassMessages,
  parseChunkModelOutput,
  parseTranslatedBlocks,
  resolveTranslationTone,
  stripBlockMarkers
} from '../../server/src/pipeline/prompts.js';
import type {
  DocumentBlockInput,
  GlossaryMap,
  GlossaryUpdateRequest,
  JobStatus,
  LLMClient,
  LLMProviderType,
  TranslateDocumentRequest,
  TranslatedBlock,
  TranslationJob,
  TranslationTone
} from '../../server/src/types.js';
import { buildWorkerCacheKey, sha256Hex, WorkerTranslationCache } from './cache.js';
import { buildWorkerConfig, type WorkerEnv } from './env.js';

const JOB_STORAGE_KEY = 'job_state_v1';

/**
 * SQLite-backed Durable Object managing stateful chunked document jobs and session glossaries
 * consistently across Cloudflare Workers edge isolates.
 */
export class TranslatorJobDO {
  private readonly ctx: DurableObjectState;
  private readonly env: WorkerEnv;
  private readonly cache = new WorkerTranslationCache(200);
  private readonly llmOverride?: LLMClient;
  private job: TranslationJob | null = null;
  private abortController: AbortController | null = null;

  constructor(ctx: DurableObjectState, env: WorkerEnv, llmOverride?: LLMClient) {
    this.ctx = ctx;
    this.env = env;
    this.llmOverride = llmOverride;
  }

  private async ensureLoaded(): Promise<TranslationJob | null> {
    if (this.job) return this.job;
    const stored = await this.ctx.storage.get<TranslationJob>(JOB_STORAGE_KEY);
    if (stored) {
      this.job = stored;
    }
    return this.job;
  }

  private async persistJob(): Promise<void> {
    if (!this.job) return;
    await this.ctx.storage.put(JOB_STORAGE_KEY, this.job);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (request.method === 'POST' && pathname === '/internal/document') {
      const payload = (await request.json()) as TranslateDocumentRequest & { jobId: string };
      return this.handleStartDocument(payload);
    }

    if (request.method === 'GET' && pathname === '/internal/status') {
      const job = await this.ensureLoaded();
      if (!job) {
        return Response.json({ error: 'Translation job not found.' }, { status: 404 });
      }
      return Response.json(job);
    }

    if (request.method === 'POST' && pathname === '/internal/cancel') {
      const job = await this.ensureLoaded();
      if (!job) {
        return Response.json({ error: 'Translation job not found.' }, { status: 404 });
      }
      if (job.status === 'queued' || job.status === 'running') {
        job.status = 'cancelled';
        job.updatedAt = Date.now();
        this.abortController?.abort(new DOMException('Cancelled by user', 'AbortError'));
        await this.persistJob();
      }
      return Response.json(job);
    }

    if (request.method === 'GET' && pathname === '/internal/glossary') {
      const jobId = url.searchParams.get('jobId') || 'default';
      const job = await this.ensureSessionGlossary(jobId);
      return Response.json({
        jobId: job.jobId,
        glossary: job.glossary,
        lockedTerms: job.lockedTerms,
        version: job.glossaryVersion
      });
    }

    if (request.method === 'POST' && pathname === '/internal/glossary') {
      const body = (await request.json()) as GlossaryUpdateRequest;
      const job = await this.ensureSessionGlossary(body.jobId || 'default');
      const lockedSet = new Set<string>(job.lockedTerms);
      let changed = false;

      if (body.remove && body.term) {
        const term = body.term.trim();
        if (term in job.glossary || lockedSet.has(term)) {
          delete job.glossary[term];
          lockedSet.delete(term);
          changed = true;
        }
      } else {
        const incoming: GlossaryMap = { ...(body.entries ?? {}) };
        if (body.term && body.translation !== undefined) {
          incoming[body.term] = body.translation;
        }
        const lock = body.locked ?? true;

        if (body.term && body.term.trim() in job.glossary && body.locked !== undefined) {
          const cleanTerm = body.term.trim();
          if (body.locked && !lockedSet.has(cleanTerm)) {
            lockedSet.add(cleanTerm);
            changed = true;
          } else if (!body.locked && lockedSet.has(cleanTerm)) {
            lockedSet.delete(cleanTerm);
            changed = true;
          }
        }

        if (Object.keys(incoming).length > 0) {
          const res = mergeGlossary(job.glossary, lockedSet, incoming, {
            lockIncoming: lock,
            overrideLocked: true
          });
          if (res.changed) changed = true;
        }
      }

      if (changed) {
        job.glossaryVersion++;
        job.lockedTerms = Array.from(lockedSet);
        job.updatedAt = Date.now();
        await this.persistJob();
      }

      return Response.json({
        jobId: job.jobId,
        glossary: job.glossary,
        lockedTerms: job.lockedTerms,
        version: job.glossaryVersion
      });
    }

    return Response.json({ error: 'Not found' }, { status: 404 });
  }

  private async ensureSessionGlossary(jobId: string): Promise<TranslationJob> {
    const existing = await this.ensureLoaded();
    if (existing) return existing;

    const config = buildWorkerConfig(this.env);
    const now = Date.now();
    this.job = {
      jobId,
      title: 'Session Glossary',
      model: config.defaultModel,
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
    await this.persistJob();
    return this.job;
  }

  private async handleStartDocument(
    request: TranslateDocumentRequest & { jobId: string }
  ): Promise<Response> {
    const config = buildWorkerConfig(this.env);
    const model = request.model?.trim() || config.defaultModel;
    const tone: TranslationTone = resolveTranslationTone(request.tone, request.style);
    const polishPass = Boolean(request.polishPass);

    const targetTokens = Math.min(
      Math.max(request.chunkTargetTokens ?? config.defaultChunkTargetTokens, config.minChunkTokens),
      config.maxChunkTokens
    );

    const hasBlocks = Array.isArray(request.blocks) && request.blocks.length > 0;
    const chunks = hasBlocks
      ? splitBlocksIntoChunks(request.blocks!, {
          targetTokens,
          minTokens: config.minChunkTokens,
          maxTokens: config.maxChunkTokens
        })
      : splitTextIntoChunks(request.text ?? '', {
          targetTokens,
          minTokens: config.minChunkTokens,
          maxTokens: config.maxChunkTokens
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
    const now = Date.now();
    this.job = {
      jobId: request.jobId,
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

    await this.persistJob();

    if (chunks.length > 0) {
      this.abortController = new AbortController();
      const apiKeyOverride = request.llmApiKey;
      this.ctx.waitUntil(this.processJob(apiKeyOverride));
    }

    return Response.json(
      {
        jobId: this.job.jobId,
        status: this.job.status,
        title: this.job.title,
        model: this.job.model,
        tone: this.job.tone,
        polishPass: this.job.polishPass,
        totalChunks: this.job.totalChunks,
        estimatedTokens: this.job.estimatedTokens,
        glossaryVersion: this.job.glossaryVersion
      },
      { status: 202 }
    );
  }

  private async processJob(apiKeyOverride?: string): Promise<void> {
    const job = this.job;
    if (!job) return;

    const config = buildWorkerConfig(this.env);
    const llm = this.llmOverride ?? new LocalLLMClient(config);
    const ac = this.abortController ?? new AbortController();

    const blockMap = new Map<string, DocumentBlockInput>();
    for (const b of job.sourceBlocks ?? []) {
      blockMap.set(b.id, b);
    }

    job.status = 'running';
    job.updatedAt = Date.now();
    await this.persistJob();

    const translatedParts: string[] = [];
    const translatedBlocksAccum: TranslatedBlock[] = [];

    try {
      for (const chunk of job.chunks) {
        if (ac.signal.aborted || (job.status as JobStatus) === 'cancelled') {
          job.status = 'cancelled';
          job.updatedAt = Date.now();
          await this.persistJob();
          return;
        }

        chunk.status = 'running';
        job.updatedAt = Date.now();
        const chunkStarted = Date.now();

        const lockedSet = new Set<string>(job.lockedTerms);
        const hasBlockMarkers = Boolean(chunk.blockIds && chunk.blockIds.length > 0);
        const activeGlossary = selectPromptGlossary(
          job.glossary,
          lockedSet,
          chunk.displaySourceText,
          60
        );
        const prevSentences = [...job.lastTranslatedSentences];
        const prevContextHash = await sha256Hex(
          `${prevSentences.join(' ')}::${JSON.stringify(activeGlossary)}`
        );
        const chunkHash = await sha256Hex(chunk.sourceText);

        const cacheKey = await buildWorkerCacheKey({
          kind: 'chunk',
          model: job.model,
          tone: job.tone,
          polishPass: job.polishPass,
          chunkHash,
          glossaryVersion: job.glossaryVersion,
          prevContextHash
        });

        let cleanTranslation = '';
        let extractedGlossary: GlossaryMap = {};
        let fromCache = false;

        const cached = await this.cache.get(cacheKey);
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
            tone: job.tone,
            title: job.title
          });

          const rawResponse = await llm.chat({
            model: job.model,
            messages,
            numCtx: config.numCtx,
            maxPredictTokens: config.maxPredictTokens,
            temperature: config.temperature,
            baseUrl: job.llmBaseUrl,
            provider: job.llmProvider as LLMProviderType | undefined,
            apiKey: apiKeyOverride,
            signal: ac.signal
          });

          const parsed = parseChunkModelOutput(rawResponse);
          cleanTranslation = parsed.translation;
          extractedGlossary = parsed.extractedGlossary;

          if (job.polishPass && cleanTranslation.trim()) {
            const polishMessages = buildPolishPassMessages({
              draftEnglish: cleanTranslation,
              tone: job.tone,
              hasBlockMarkers,
              glossary: { ...activeGlossary, ...extractedGlossary },
              previousSentences: prevSentences
            });

            const polished = await llm.chat({
              model: job.model,
              messages: polishMessages,
              numCtx: config.numCtx,
              maxPredictTokens: config.maxPredictTokens,
              temperature: Math.min(config.temperature, 0.2),
              baseUrl: job.llmBaseUrl,
              provider: job.llmProvider as LLMProviderType | undefined,
              apiKey: apiKeyOverride,
              signal: ac.signal
            });

            const polishedTrimmed = polished.trim();
            if (polishedTrimmed) {
              if (hasBlockMarkers && chunk.blockIds) {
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

          this.cache.set(
            cacheKey,
            {
              translation: cleanTranslation,
              extractedGlossary,
              model: job.model,
              tone: job.tone,
              polishPass: job.polishPass,
              glossaryVersion: job.glossaryVersion,
              chunkHash,
              createdAt: Date.now()
            },
            (p) => this.ctx.waitUntil(p)
          );
        }

        if (Object.keys(extractedGlossary).length > 0) {
          const merged = mergeGlossary(job.glossary, lockedSet, extractedGlossary, {
            lockIncoming: false,
            overrideLocked: false
          });
          if (merged.changed) {
            job.glossaryVersion++;
            job.lockedTerms = Array.from(lockedSet);
          }
        }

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
        job.updatedAt = Date.now();
        await this.persistJob();
      }

      job.status = 'completed';
      job.progress = 100;
      job.completedAt = Date.now();
      job.updatedAt = job.completedAt;
      await this.persistJob();
    } catch (err) {
      if (ac.signal.aborted || (job.status as JobStatus) === 'cancelled') {
        job.status = 'cancelled';
        job.updatedAt = Date.now();
        await this.persistJob();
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
      await this.persistJob();
    }
  }
}

