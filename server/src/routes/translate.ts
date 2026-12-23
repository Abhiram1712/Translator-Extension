import type { FastifyInstance } from 'fastify';
import type { ServerConfig } from '../config.js';
import type {
  TranslateBatchRequest,
  TranslateDocumentRequest,
  TranslateTextRequest
} from '../types.js';
import type { TranslationService } from '../pipeline/translator.js';

function sendSseEvent(
  raw: NodeJS.WritableStream,
  event: string,
  payload: unknown
): void {
  raw.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
}

export function registerTranslateRoutes(
  app: FastifyInstance,
  deps: { config: ServerConfig; translator: TranslationService }
): void {
  /**
   * POST /api/translate/text
   * Instant translation for highlighted selections or short snippets. Supports SSE streaming.
   */
  app.post<{ Body: TranslateTextRequest }>('/api/translate/text', async (request, reply) => {
    const body = request.body ?? ({} as TranslateTextRequest);
    if (!body.text || typeof body.text !== 'string' || !body.text.trim()) {
      return reply.code(400).send({ error: 'Field "text" must be a non-empty string.' });
    }

    const acceptHeader = request.headers.accept ?? '';
    const wantsStream =
      body.stream === true ||
      (body.stream !== false && acceptHeader.includes('text/event-stream'));

    if (!wantsStream) {
      try {
        const result = await deps.translator.translateText(body);
        return reply.send(result);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Translation failed';
        return reply.code(502).send({ error: message });
      }
    }

    reply.hijack();
    const origin = request.headers.origin ?? '*';
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': deps.config.corsOrigin === '*' ? '*' : origin,
      'Access-Control-Allow-Private-Network': 'true'
    });

    const ac = new AbortController();
    const keepAliveTimer = setInterval(() => {
      if (!reply.raw.writableEnded) {
        reply.raw.write(': keepalive\n\n');
      }
    }, 15000);
    keepAliveTimer.unref?.();

    reply.raw.on('close', () => {
      clearInterval(keepAliveTimer);
      if (!reply.raw.writableEnded) {
        ac.abort(new DOMException('Client disconnected', 'AbortError'));
      }
    });

    let draftAccumulated = '';
    let polishAccumulated = '';
    try {
      const result = await deps.translator.translateText(body, {
        signal: ac.signal,
        onPhase: (phase) => {
          if (reply.raw.writableEnded) return;
          sendSseEvent(reply.raw, 'phase', { phase });
        },
        onDelta: (delta, phase) => {
          if (reply.raw.writableEnded) return;
          if (phase === 'polish') {
            polishAccumulated += delta;
            sendSseEvent(reply.raw, 'chunk', {
              delta,
              text: polishAccumulated,
              phase
            });
          } else {
            draftAccumulated += delta;
            sendSseEvent(reply.raw, 'chunk', {
              delta,
              text: draftAccumulated,
              phase
            });
          }
        }
      });

      if (!reply.raw.writableEnded) {
        sendSseEvent(reply.raw, 'done', result);
        reply.raw.end();
      }
    } catch (err) {
      if (!reply.raw.writableEnded) {
        const message = err instanceof Error ? err.message : 'Translation stream failed';
        sendSseEvent(reply.raw, 'error', { error: message });
        reply.raw.end();
      }
    } finally {
      clearInterval(keepAliveTimer);
    }
  });

  /**
   * POST /api/translate/batch
   * Fast SSE-streamed batch translation for live webpage auto-translation.
   * Emits `event: block` as soon as each paragraph completes.
   */
  app.post<{ Body: TranslateBatchRequest }>('/api/translate/batch', async (request, reply) => {
    const body = request.body ?? ({} as TranslateBatchRequest);
    if (!Array.isArray(body.blocks) || body.blocks.length === 0) {
      return reply.code(400).send({ error: 'Field "blocks" must be a non-empty array.' });
    }

    reply.hijack();
    const origin = request.headers.origin ?? '*';
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': deps.config.corsOrigin === '*' ? '*' : origin,
      'Access-Control-Allow-Private-Network': 'true'
    });

    const ac = new AbortController();
    const keepAliveTimer = setInterval(() => {
      if (!reply.raw.writableEnded) {
        reply.raw.write(': keepalive\n\n');
      }
    }, 15000);
    keepAliveTimer.unref?.();

    reply.raw.on('close', () => {
      clearInterval(keepAliveTimer);
      if (!reply.raw.writableEnded) {
        ac.abort(new DOMException('Client disconnected', 'AbortError'));
      }
    });

    try {
      const summary = await deps.translator.translateBatchStream(body, {
        signal: ac.signal,
        onBlock: (block) => {
          if (reply.raw.writableEnded) return;
          sendSseEvent(reply.raw, 'block', block);
        }
      });

      if (!reply.raw.writableEnded) {
        sendSseEvent(reply.raw, 'done', summary);
        reply.raw.end();
      }
    } catch (err) {
      if (!reply.raw.writableEnded) {
        const message = err instanceof Error ? err.message : 'Batch translation failed';
        sendSseEvent(reply.raw, 'error', { error: message });
        reply.raw.end();
      }
    } finally {
      clearInterval(keepAliveTimer);
    }
  });

  /**
   * POST /api/translate/document
   * Starts a background chunked translation job and returns jobId immediately.
   */
  app.post<{ Body: TranslateDocumentRequest }>('/api/translate/document', async (request, reply) => {
    const body = request.body ?? ({} as TranslateDocumentRequest);
    const hasText = typeof body.text === 'string' && body.text.trim().length > 0;
    const hasBlocks = Array.isArray(body.blocks) && body.blocks.some((b) => b.text?.trim());

    if (!hasText && !hasBlocks) {
      return reply.code(400).send({
        error: 'Either non-empty "text" or non-empty "blocks" must be provided.'
      });
    }

    const job = deps.translator.startDocumentJob(body);
    return reply.code(202).send({
      jobId: job.jobId,
      status: job.status,
      title: job.title,
      model: job.model,
      tone: job.tone,
      polishPass: job.polishPass,
      totalChunks: job.totalChunks,
      estimatedTokens: job.estimatedTokens,
      glossaryVersion: job.glossaryVersion
    });
  });

  /**
   * GET /api/translate/status/:jobId
   * Returns progress percentage, completed chunks, current glossary, and partial/final translated output.
   */
  app.get<{ Params: { jobId: string } }>('/api/translate/status/:jobId', async (request, reply) => {
    const job = deps.translator.getJob(request.params.jobId);
    if (!job) {
      return reply.code(404).send({ error: `Translation job "${request.params.jobId}" not found.` });
    }
    return reply.send(job);
  });

  /**
   * POST /api/translate/cancel/:jobId
   * Cancels an active document translation job.
   */
  app.post<{ Params: { jobId: string } }>('/api/translate/cancel/:jobId', async (request, reply) => {
    const job = deps.translator.cancelJob(request.params.jobId);
    if (!job) {
      return reply.code(404).send({ error: `Translation job "${request.params.jobId}" not found.` });
    }
    return reply.send(job);
  });
}
