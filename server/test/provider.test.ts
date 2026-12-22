import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';
import {
  LocalLLMClient,
  buildGeminiRestStreamUrl,
  buildGeminiThinkingConfig,
  buildOpenAIEndpoint
} from '../src/llm/provider.js';

test('buildOpenAIEndpoint and Gemini REST URL builders resolve endpoints cleanly', () => {
  assert.equal(
    buildOpenAIEndpoint('https://generativelanguage.googleapis.com/v1beta/openai', 'chat/completions'),
    'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions'
  );
  assert.equal(
    buildOpenAIEndpoint('https://generativelanguage.googleapis.com/v1beta/openai/', 'models'),
    'https://generativelanguage.googleapis.com/v1beta/openai/models'
  );
  assert.equal(
    buildOpenAIEndpoint('https://api.openai.com/v1', 'chat/completions'),
    'https://api.openai.com/v1/chat/completions'
  );
  assert.equal(
    buildOpenAIEndpoint('http://localhost:8080', 'chat/completions'),
    'http://localhost:8080/v1/chat/completions'
  );
  assert.equal(
    buildGeminiRestStreamUrl(
      'https://generativelanguage.googleapis.com/v1beta/openai',
      'gemini-3.5-flash-lite'
    ),
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:streamGenerateContent?alt=sse'
  );
  assert.deepEqual(buildGeminiThinkingConfig('gemini-3.5-flash-lite'), {
    thinkingLevel: 'minimal'
  });
  assert.deepEqual(buildGeminiThinkingConfig('gemini-2.5-flash'), {
    thinkingBudget: 0
  });
});

test('loadConfig reads LLM_PROVIDER, LLM_BASE_URL, LLM_API_KEY, LLM_MODEL, and cooldown', () => {
  const prev = {
    LLM_PROVIDER: process.env.LLM_PROVIDER,
    LLM_BASE_URL: process.env.LLM_BASE_URL,
    LLM_API_KEY: process.env.LLM_API_KEY,
    LLM_MODEL: process.env.LLM_MODEL,
    RATE_LIMIT_COOLDOWN_MS: process.env.RATE_LIMIT_COOLDOWN_MS
  };

  try {
    process.env.LLM_PROVIDER = 'openai';
    process.env.LLM_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/';
    process.env.LLM_API_KEY = 'AIzaTestKey123';
    process.env.LLM_MODEL = 'gemini-3.5-flash-lite';
    process.env.RATE_LIMIT_COOLDOWN_MS = '300';

    const cfg = loadConfig();
    assert.equal(cfg.llmProvider, 'openai');
    assert.equal(cfg.llmBaseUrl, 'https://generativelanguage.googleapis.com/v1beta/openai');
    assert.equal(cfg.llmApiKey, 'AIzaTestKey123');
    assert.equal(cfg.defaultModel, 'gemini-3.5-flash-lite');
    assert.equal(cfg.rateLimitCooldownMs, 300);
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('LocalLLMClient uses Gemini streamGenerateContent SSE + minimal thinking and OpenAI non-stream chat', async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; headers: Record<string, string>; body?: Record<string, unknown> }> = [];

  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    requests.push({ url, headers, body });

    if (url.endsWith('/models')) {
      return new Response(
        JSON.stringify({ data: [{ id: 'models/gemini-3.5-flash-lite' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes(':streamGenerateContent?alt=sse')) {
      const sse = [
        'data: {"candidates":[{"content":{"parts":[{"text":"internal thought","thought":true},{"text":"Hello "}]}}]}',
        '',
        'data: {"candidates":[{"content":{"parts":[{"text":"Gemini!"}]}}]}',
        ''
      ].join('\n');
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }

    return new Response(
      JSON.stringify({ choices: [{ message: { content: 'Gemini translation.' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const baseCfg = loadConfig();
    const client = new LocalLLMClient({
      ...baseCfg,
      llmProvider: 'openai',
      llmBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      llmApiKey: 'test-gemini-key',
      defaultModel: 'gemini-3.5-flash-lite'
    });

    const health = await client.checkHealth();
    assert.equal(health.reachable, true);
    assert.equal(health.hasApiKey, true);
    assert.deepEqual(health.models, ['gemini-3.5-flash-lite']);
    assert.equal(requests[0].url, 'https://generativelanguage.googleapis.com/v1beta/openai/models');
    assert.equal(requests[0].headers.Authorization, 'Bearer test-gemini-key');

    const reply = await client.chat({
      model: 'gemini-3.5-flash-lite',
      messages: [{ role: 'user', content: '你好' }],
      numCtx: 8192,
      maxPredictTokens: 1024,
      temperature: 0.2,
      minimalThinking: true
    });
    assert.equal(reply, 'Gemini translation.');
    assert.equal(
      requests[1].url,
      'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions'
    );
    assert.equal(requests[1].headers.Authorization, 'Bearer test-gemini-key');
    assert.equal(requests[1].body?.n_ctx, undefined);
    assert.equal(requests[1].body?.reasoning_effort, 'minimal');

    const streamed: string[] = [];
    const full = await client.chatStream(
      {
        model: 'gemini-3.5-flash-lite',
        messages: [
          { role: 'system', content: 'Translate quickly.' },
          { role: 'user', content: '你好' }
        ],
        numCtx: 8192,
        maxPredictTokens: 1024,
        temperature: 0.2,
        minimalThinking: true
      },
      (d) => streamed.push(d)
    );
    assert.equal(full, 'Hello Gemini!');
    assert.deepEqual(streamed, ['Hello ', 'Gemini!']);
    assert.equal(
      requests[2].url,
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:streamGenerateContent?alt=sse'
    );
    assert.equal(requests[2].headers['x-goog-api-key'], 'test-gemini-key');
    const genCfg = requests[2].body?.generationConfig as Record<string, unknown>;
    assert.deepEqual(genCfg.thinkingConfig, { thinkingLevel: 'minimal' });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
