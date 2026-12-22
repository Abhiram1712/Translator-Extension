import type { FastifyInstance } from 'fastify';
import type { GlossaryUpdateRequest } from '../types.js';
import type { TranslationService } from '../pipeline/translator.js';

export function registerGlossaryRoutes(
  app: FastifyInstance,
  deps: { translator: TranslationService }
): void {
  /**
   * GET /api/glossary/:jobId
   * Retrieves active glossary, locked terms, and glossary version for a job (or "default" session).
   */
  app.get<{ Params: { jobId: string } }>('/api/glossary/:jobId', async (request, reply) => {
    const data = deps.translator.getOrCreateSessionGlossary(request.params.jobId);
    return reply.send(data);
  });

  /**
   * POST /api/glossary
   * Lock, update, or remove custom term translations for a job/session.
   */
  app.post<{ Body: GlossaryUpdateRequest }>('/api/glossary', async (request, reply) => {
    const body = request.body ?? ({} as GlossaryUpdateRequest);
    const jobId = body.jobId?.trim() || 'default';

    if (!body.term && !body.entries) {
      return reply.code(400).send({
        error: 'Provide either "term" + "translation" (or "remove": true) or "entries".'
      });
    }

    const updated = deps.translator.updateGlossary({
      jobId,
      term: body.term,
      translation: body.translation,
      entries: body.entries,
      locked: body.locked,
      remove: body.remove
    });

    return reply.send(updated);
  });

  /**
   * DELETE /api/glossary/:jobId/:term
   * Removes a term from the session glossary.
   */
  app.delete<{ Params: { jobId: string; term: string } }>(
    '/api/glossary/:jobId/:term',
    async (request, reply) => {
      const updated = deps.translator.updateGlossary({
        jobId: request.params.jobId,
        term: decodeURIComponent(request.params.term),
        remove: true
      });
      return reply.send(updated);
    }
  );
}
