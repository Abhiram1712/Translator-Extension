import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createApp } from '../src/app.js';
import { TranslationCache } from '../src/cache/cache.js';
import { TransientLLMError, withExponentialBackoff } from '../src/llm/retry.js';
import type { LLMChatOptions, LLMClient } from '../src/types.js';

class MockLLMClient implements LLMClient {
  calls: LLMChatOptions[] = [];

  async chat(options: LLMChatOptions): Promise<string> {
    this.calls.push(options);
    const userMsg = options.messages.at(-1)?.content ?? '';

    if (userMsg.startsWith('Polish this English draft:')) {
      if (userMsg.includes('@@b0@@')) {
        return `@@b0@@\nSystem Overview (Polished)\n\n@@b1@@\nQwen runs smoothly inside 6 GB of VRAM.`;
      }
      return 'Polished natural English output.';
    }

    if (userMsg.includes('@@b0@@')) {
      return `@@b0@@\nSystem Overview\n\n@@b1@@\nQwen runs cleanly inside 6 GB VRAM.\n\n<GLOSSARY_JSON>{"通义千问":"Qwen"}</GLOSSARY_JSON>`;
    }

    if (userMsg.includes('section 1 of 2')) {
      return `Zhang Wei built the local translator engine. It fits inside 6 GB VRAM.\n\n<GLOSSARY_JSON>{"张伟":"Zhang Wei","本地引擎":"local translator engine"}</GLOSSARY_JSON>`;
    }

    if (userMsg.includes('section 2 of 2')) {
      return `He later deployed the engine across mobile devices.\n\n<GLOSSARY_JSON>{}</GLOSSARY_JSON>`;
    }

    return 'Translated selection output.';
  }

  async chatStream(options: LLMChatOptions, onDelta: (delta: string) => void): Promise<string> {
    this.calls.push(options);
    const userMsg = options.messages.at(-1)?.content ?? '';

    if (userMsg.includes('Translate and rewrite these blocks as NDJSON lines:')) {
      const lines = [
        '{"id":"q0","text":"First streamed paragraph."}\n',
        '{"id":"q1","text":"Second streamed paragraph."}\n'
      ];
      for (const line of lines) {
        onDelta(line);
      }
      return lines.join('');
    }

    const chunks = userMsg.startsWith('Polish this English draft:')
      ? ['Polished ', 'hello ', 'world.']
      : ['Hello ', 'world ', 'from Qwen.'];
    for (const c of chunks) {
      onDelta(c);
    }
    return chunks.join('');
  }

  async checkHealth() {
    return {
      reachable: true,
      provider: 'ollama' as const,
      baseUrl: 'http://localhost:11434',
      models: ['qwen2.5:7b-instruct-q4_K_M']
    };
  }
}

test('withExponentialBackoff retries transient errors up to maxRetries=2', async () => {
  let attempts = 0;
  const res = await withExponentialBackoff(
    async () => {
      attempts++;
      if (attempts < 3) {
        throw new TransientLLMError('Temporary Ollama timeout', 504);
      }
      return 'ok';
    },
    { maxRetries: 2, baseDelayMs: 10, maxDelayMs: 30 }
  );

  assert.equal(res, 'ok');
  assert.equal(attempts, 3);
});

test('API end-to-end: health, SSE text translation, document continuity + glossary lock', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-api-test-'));
  const cache = new TranslationCache(path.join(tmpDir, 'cache.json'), 100);
  const mockLlm = new MockLLMClient();

  const { app } = await createApp({
    config: {
      numCtx: 16384 // Verify createApp enforces strict <= 8192 cap!
    },
    llmClient: mockLlm,
    cache
  });

  try {
    // 1. Health endpoint + strict num_ctx 8192 check + PNA header
    const healthRes = await app.inject({ method: 'GET', url: '/api/health' });
    assert.equal(healthRes.statusCode, 200);
    assert.equal(healthRes.headers['access-control-allow-private-network'], 'true');
    const healthBody = healthRes.json();
    assert.equal(healthBody.numCtx, 8192);
    assert.equal(healthBody.llm.reachable, true);

    // 2. JSON text translation + caching
    const textRes = await app.inject({
      method: 'POST',
      url: '/api/translate/text',
      payload: { text: '你好世界', stream: false }
    });
    assert.equal(textRes.statusCode, 200);
    assert.equal(textRes.json().translation, 'Translated selection output.');
    assert.equal(textRes.json().cached, false);
    assert.equal(mockLlm.calls[0].numCtx, 8192);

    const textCachedRes = await app.inject({
      method: 'POST',
      url: '/api/translate/text',
      payload: { text: '你好世界', stream: false }
    });
    assert.equal(textCachedRes.json().cached, true);

    // 3. SSE streaming text translation
    const sseRes = await app.inject({
      method: 'POST',
      url: '/api/translate/text',
      payload: { text: '流式测试', stream: true }
    });
    assert.equal(sseRes.statusCode, 200);
    assert.ok(sseRes.headers['content-type']?.includes('text/event-stream'));
    assert.ok(sseRes.body.includes('event: chunk'));
    assert.ok(sseRes.body.includes('event: done'));
    assert.ok(sseRes.body.includes('Hello world from Qwen.'));

    // 4. Document job with blocks + glossary extraction
    const docRes = await app.inject({
      method: 'POST',
      url: '/api/translate/document',
      payload: {
        title: '测试文档',
        blocks: [
          { id: 'b0', tag: 'h2', text: '系统概述' },
          { id: 'b1', tag: 'p', text: '通义千问在6GB显存下稳定运行。' }
        ]
      }
    });
    assert.equal(docRes.statusCode, 202);
    const { jobId } = docRes.json() as { jobId: string };

    // Wait briefly for async job loop
    let statusBody: Record<string, unknown> = {};
    for (let i = 0; i < 20; i++) {
      const s = await app.inject({ method: 'GET', url: `/api/translate/status/${jobId}` });
      statusBody = s.json();
      if (statusBody.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.equal(statusBody.status, 'completed');
    assert.equal(statusBody.progress, 100);
    assert.deepEqual(statusBody.glossary, { 通义千问: 'Qwen' });
    const translatedBlocks = statusBody.translatedBlocks as Array<{ id: string; translation: string }>;
    assert.equal(translatedBlocks[0].translation, 'System Overview');
    assert.equal(translatedBlocks[1].translation, 'Qwen runs cleanly inside 6 GB VRAM.');

    // 5. Lock custom glossary term via POST /api/glossary
    const lockRes = await app.inject({
      method: 'POST',
      url: '/api/glossary',
      payload: { jobId, term: '通义千问', translation: 'Qwen 2.5', locked: true }
    });
    assert.equal(lockRes.statusCode, 200);
    assert.equal(lockRes.json().glossary['通义千问'], 'Qwen 2.5');
    assert.ok(lockRes.json().lockedTerms.includes('通义千问'));

    const getGlossRes = await app.inject({ method: 'GET', url: `/api/glossary/${jobId}` });
    assert.equal(getGlossRes.statusCode, 200);
    assert.equal(getGlossRes.json().glossary['通义千问'], 'Qwen 2.5');

    // 6. Multi-chunk continuity: chunk 2 receives chunk 1 glossary + trailing sentences
    mockLlm.calls = [];
    const filler = '本地大语言模型在受限显存环境下通过分块流水线实现长文档高一致性翻译。'.repeat(60); // ~1800 tokens
    const p1 = `张伟在第一段开发了一个本地引擎。\n\n${filler}`;
    const p2 = `张伟随后把本地引擎扩展到手机浏览器端运行。\n\n${filler}`;
    const multiRes = await app.inject({
      method: 'POST',
      url: '/api/translate/document',
      payload: {
        title: '连续性测试',
        chunkTargetTokens: 1850,
        text: `${p1}\n\n${p2}`
      }
    });
    assert.equal(multiRes.statusCode, 202);
    const multiJobId = (multiRes.json() as { jobId: string }).jobId;

    let multiStatus: Record<string, unknown> = {};
    for (let i = 0; i < 20; i++) {
      const s = await app.inject({ method: 'GET', url: `/api/translate/status/${multiJobId}` });
      multiStatus = s.json();
      if (multiStatus.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.equal(multiStatus.status, 'completed');
    assert.equal(multiStatus.totalChunks, 2);
    assert.equal(mockLlm.calls.length, 2);
    const chunk2SystemPrompt = mockLlm.calls[1].messages[0].content;
    assert.ok(chunk2SystemPrompt.includes('张伟 => Zhang Wei'));
    assert.ok(chunk2SystemPrompt.includes('It fits inside 6 GB VRAM.'));

    // 7. Rewrite tones + polishPass (text SSE, text JSON cache isolation, and document blocks)
    mockLlm.calls = [];
    const formalTextRes = await app.inject({
      method: 'POST',
      url: '/api/translate/text',
      payload: { text: '你好世界', tone: 'formal', polishPass: false, stream: false }
    });
    assert.equal(formalTextRes.statusCode, 200);
    assert.equal(formalTextRes.json().cached, false);
    assert.equal(formalTextRes.json().tone, 'formal');
    assert.ok(mockLlm.calls[0].messages[0].content.includes('FORMAL & EDITORIAL ENGLISH'));

    // Polish pass on SSE text translation emits phase=draft + phase=polish
    mockLlm.calls = [];
    const polishSseRes = await app.inject({
      method: 'POST',
      url: '/api/translate/text',
      payload: { text: '二次润色测试', tone: 'technical', polishPass: true, stream: true }
    });
    assert.equal(polishSseRes.statusCode, 200);
    assert.ok(polishSseRes.body.includes('"phase":"polish"'));
    assert.ok(polishSseRes.body.includes('Polished hello world.'));
    assert.equal(mockLlm.calls.length, 2);
    assert.equal(mockLlm.calls[1].numCtx, 8192);

    // Polish pass on document blocks runs English-only editing pass and preserves @@blockId@@ alignment
    mockLlm.calls = [];
    const polishDocRes = await app.inject({
      method: 'POST',
      url: '/api/translate/document',
      payload: {
        title: '润色测试文档',
        tone: 'formal',
        polishPass: true,
        blocks: [
          { id: 'b0', tag: 'h2', text: '系统概述' },
          { id: 'b1', tag: 'p', text: '通义千问在6GB显存下稳定运行。' }
        ]
      }
    });
    assert.equal(polishDocRes.statusCode, 202);
    const polishJobId = (polishDocRes.json() as { jobId: string }).jobId;

    let polishStatus: Record<string, unknown> = {};
    for (let i = 0; i < 20; i++) {
      const s = await app.inject({ method: 'GET', url: `/api/translate/status/${polishJobId}` });
      polishStatus = s.json();
      if (polishStatus.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 20));
    }

    assert.equal(polishStatus.status, 'completed');
    assert.equal(polishStatus.tone, 'formal');
    assert.equal(polishStatus.polishPass, true);
    assert.equal(mockLlm.calls.length, 2);
    const polishedBlocks = polishStatus.translatedBlocks as Array<{ id: string; translation: string }>;
    assert.equal(polishedBlocks[0].translation, 'System Overview (Polished)');
    assert.equal(polishedBlocks[1].translation, 'Qwen runs smoothly inside 6 GB of VRAM.');

    // 8. Fast live-page SSE batch streaming (/api/translate/batch) + per-block caching
    mockLlm.calls = [];
    const batchRes = await app.inject({
      method: 'POST',
      url: '/api/translate/batch',
      payload: {
        tone: 'natural',
        blocks: [
          { id: 'q0', text: '第一段中文内容测试。' },
          { id: 'q1', text: '第二段中文内容测试。' }
        ]
      }
    });
    assert.equal(batchRes.statusCode, 200);
    assert.ok(batchRes.headers['content-type']?.includes('text/event-stream'));
    assert.ok(batchRes.body.includes('event: block'));
    assert.ok(batchRes.body.includes('First streamed paragraph.'));
    assert.ok(batchRes.body.includes('Second streamed paragraph.'));
    assert.equal(mockLlm.calls.length, 1);
    assert.equal(mockLlm.calls[0].minimalThinking, true);
    assert.ok(!mockLlm.calls[0].messages[0].content.includes('GLOSSARY_JSON'));

    // Re-running the exact same batch hits block cache at 0 ms with 0 new LLM calls
    mockLlm.calls = [];
    const batchCachedRes = await app.inject({
      method: 'POST',
      url: '/api/translate/batch',
      payload: {
        tone: 'natural',
        blocks: [
          { id: 'q0', text: '第一段中文内容测试。' },
          { id: 'q1', text: '第二段中文内容测试。' }
        ]
      }
    });
    assert.equal(batchCachedRes.statusCode, 200);
    assert.equal(mockLlm.calls.length, 0);
    assert.ok(batchCachedRes.body.includes('"cachedCount":2'));

    // 9. Render liveness endpoints (/ and /healthz) respond cleanly without calling LLM
    mockLlm.calls = [];
    const rootRes = await app.inject({ method: 'GET', url: '/' });
    assert.equal(rootRes.statusCode, 200);
    assert.equal(rootRes.json().status, 'ok');

    const healthzRes = await app.inject({ method: 'GET', url: '/healthz' });
    assert.equal(healthzRes.statusCode, 200);
    assert.equal(healthzRes.json().status, 'ok');
    assert.equal(mockLlm.calls.length, 0);
  } finally {
    await app.close();
    await cache.flush();
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('SERVER_AUTH_TOKEN protects /api/* routes while keeping /healthz open for Render', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-auth-test-'));
  const cache = new TranslationCache(path.join(tmpDir, 'cache.json'), 50);
  const mockLlm = new MockLLMClient();

  const { app } = await createApp({
    config: { serverAuthToken: 'render-secret-123' },
    llmClient: mockLlm,
    cache
  });

  try {
    const healthz = await app.inject({ method: 'GET', url: '/healthz' });
    assert.equal(healthz.statusCode, 200);

    const unauth = await app.inject({ method: 'GET', url: '/api/health' });
    assert.equal(unauth.statusCode, 401);

    const wrong = await app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { 'x-server-token': 'wrong' }
    });
    assert.equal(wrong.statusCode, 401);

    const validHeader = await app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { 'x-server-token': 'render-secret-123' }
    });
    assert.equal(validHeader.statusCode, 200);
    assert.equal(validHeader.json().authRequired, true);

    const validBearer = await app.inject({
      method: 'POST',
      url: '/api/translate/text',
      headers: { authorization: 'Bearer render-secret-123' },
      payload: { text: '你好', stream: false }
    });
    assert.equal(validBearer.statusCode, 200);
  } finally {
    await app.close();
    await cache.flush();
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 3 });
  }
});
