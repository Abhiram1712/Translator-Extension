import test from 'node:test';
import assert from 'node:assert/strict';
import type { LLMChatOptions, LLMClient } from '../../server/src/types.js';
import { WorkerTranslationCache } from '../src/cache.js';
import type { WorkerEnv } from '../src/env.js';
import { createWorkerHandler } from '../src/index.js';

class MockWorkerLLM implements LLMClient {
  calls: LLMChatOptions[] = [];

  async chat(options: LLMChatOptions): Promise<string> {
    this.calls.push(options);
    const userMsg = options.messages.at(-1)?.content ?? '';
    if (userMsg.includes('Translate and rewrite section')) {
      return `Rewritten English chunk.\n\n<GLOSSARY_JSON>{"通义千问":"Qwen"}</GLOSSARY_JSON>`;
    }
    return 'Mock Worker translation.';
  }

  async chatStream(options: LLMChatOptions, onDelta: (delta: string) => void): Promise<string> {
    this.calls.push(options);
    const userMsg = options.messages.at(-1)?.content ?? '';
    if (userMsg.includes('NDJSON lines:')) {
      const lines = [
        '{"id":"b0","text":"First Worker paragraph."}\n',
        '{"id":"b1","text":"Second Worker paragraph."}\n'
      ];
      for (const l of lines) onDelta(l);
      return lines.join('');
    }
    const chunks = ['Hello ', 'from ', 'Cloudflare Worker.'];
    for (const c of chunks) onDelta(c);
    return chunks.join('');
  }

  async checkHealth() {
    return {
      reachable: true,
      provider: 'openai' as const,
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      hasApiKey: true,
      models: ['gemini-3.5-flash-lite']
    };
  }
}

function makeExecCtx(): { ctx: ExecutionContext; flush: () => Promise<void> } {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      pending.push(p);
    },
    passThroughOnException() {}
  } as unknown as ExecutionContext;
  return {
    ctx,
    flush: async () => {
      await Promise.allSettled(pending);
    }
  };
}

test('Cloudflare Worker handles healthz, auth guard, SSE text/batch, DO document jobs, and glossary', async () => {
  const mockLlm = new MockWorkerLLM();
  const worker = createWorkerHandler({
    llmClient: mockLlm,
    cache: new WorkerTranslationCache(100)
  });

  const env: WorkerEnv = {
    LLM_PROVIDER: 'openai',
    LLM_BASE_URL: 'https://generativelanguage.googleapis.com/v1beta/openai',
    LLM_MODEL: 'gemini-3.5-flash-lite',
    LLM_API_KEY: 'test-ai-studio-key',
    SERVER_AUTH_TOKEN: 'cf-secret-token',
    CORS_ORIGIN: '*'
  };

  const { ctx, flush } = makeExecCtx();

  // 1. Public /healthz + CORS OPTIONS
  const healthzRes = await worker.fetch(new Request('https://example.workers.dev/healthz'), env, ctx);
  assert.equal(healthzRes.status, 200);
  const healthzJson = (await healthzRes.json()) as { runtime: string };
  assert.equal(healthzJson.runtime, 'cloudflare-worker');

  const preflight = await worker.fetch(
    new Request('https://example.workers.dev/api/translate/batch', { method: 'OPTIONS' }),
    env,
    ctx
  );
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-private-network'), 'true');

  // 2. Auth enforcement on /api/*
  const unauth = await worker.fetch(new Request('https://example.workers.dev/api/health'), env, ctx);
  assert.equal(unauth.status, 401);

  const authHealth = await worker.fetch(
    new Request('https://example.workers.dev/api/health', {
      headers: { 'X-Server-Token': 'cf-secret-token' }
    }),
    env,
    ctx
  );
  assert.equal(authHealth.status, 200);
  const authHealthJson = (await authHealth.json()) as { defaultModel: string; llm: { reachable: boolean } };
  assert.equal(authHealthJson.defaultModel, 'gemini-3.5-flash-lite');
  assert.equal(authHealthJson.llm.reachable, true);

  // 3. Fast SSE batch endpoint + cache hit
  const batchRes = await worker.fetch(
    new Request('https://example.workers.dev/api/translate/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Server-Token': 'cf-secret-token' },
      body: JSON.stringify({
        tone: 'natural',
        blocks: [
          { id: 'b0', text: '第一段' },
          { id: 'b1', text: '第二段' }
        ]
      })
    }),
    env,
    ctx
  );
  assert.equal(batchRes.status, 200);
  const batchSse = await batchRes.text();
  assert.ok(batchSse.includes('First Worker paragraph.'));
  assert.ok(batchSse.includes('Second Worker paragraph.'));

  mockLlm.calls = [];
  const batchCachedRes = await worker.fetch(
    new Request('https://example.workers.dev/api/translate/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Server-Token': 'cf-secret-token' },
      body: JSON.stringify({
        tone: 'natural',
        blocks: [
          { id: 'b0', text: '第一段' },
          { id: 'b1', text: '第二段' }
        ]
      })
    }),
    env,
    ctx
  );
  const batchCachedText = await batchCachedRes.text();
  assert.equal(mockLlm.calls.length, 0);
  assert.ok(batchCachedText.includes('"cachedCount":2'));

  // 4. Document job & glossary via Durable Object (fallback stub in Node)
  const docRes = await worker.fetch(
    new Request('https://example.workers.dev/api/translate/document', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Server-Token': 'cf-secret-token' },
      body: JSON.stringify({ title: 'CF Doc', text: '通义千问在边缘节点运行。' })
    }),
    env,
    ctx
  );
  assert.equal(docRes.status, 202);
  const { jobId } = (await docRes.json()) as { jobId: string };
  await flush();

  const statusRes = await worker.fetch(
    new Request(`https://example.workers.dev/api/translate/status/${jobId}`, {
      headers: { 'X-Server-Token': 'cf-secret-token' }
    }),
    env,
    ctx
  );
  assert.equal(statusRes.status, 200);
  const statusJson = (await statusRes.json()) as {
    status: string;
    partialOutput: string;
    glossary: Record<string, string>;
  };
  assert.equal(statusJson.status, 'completed');
  assert.equal(statusJson.partialOutput, 'Rewritten English chunk.');
  assert.equal(statusJson.glossary['通义千问'], 'Qwen');

  const lockRes = await worker.fetch(
    new Request('https://example.workers.dev/api/glossary', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Server-Token': 'cf-secret-token' },
      body: JSON.stringify({ jobId, term: '边缘节点', translation: 'Edge Node', locked: true })
    }),
    env,
    ctx
  );
  assert.equal(lockRes.status, 200);
  const lockJson = (await lockRes.json()) as { glossary: Record<string, string> };
  assert.equal(lockJson.glossary['边缘节点'], 'Edge Node');
});
