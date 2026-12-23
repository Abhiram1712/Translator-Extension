import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkServerHealth,
  startDocumentTranslation,
  streamTranslateBatch,
  streamTranslateText
} from '../src/shared/api.ts';
import { DEFAULT_SETTINGS } from '../src/shared/types.ts';
import { analyzeChineseDensity } from '../src/content/detector.ts';
import { hashParagraphKey } from '../src/content/paragraphCache.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extRoot = path.resolve(__dirname, '..');

test('streamTranslateText sends tone + polishPass and parses SSE phase/chunk/done events', async () => {
  const originalFetch = globalThis.fetch;
  let capturedBody: Record<string, unknown> = {};

  const sseBody = [
    'event: phase',
    'data: {"phase":"draft"}',
    '',
    'event: chunk',
    'data: {"delta":"Draft ","text":"Draft ","phase":"draft"}',
    '',
    'event: phase',
    'data: {"phase":"polish"}',
    '',
    'event: chunk',
    'data: {"delta":"Polished ","text":"Polished ","phase":"polish"}',
    '',
    'event: chunk',
    'data: {"delta":"world!","text":"Polished world!","phase":"polish"}',
    '',
    'event: done',
    'data: {"translation":"Polished world!","tone":"formal","polishPass":true,"model":"qwen2.5:7b-instruct-q4_K_M","cached":false,"durationMs":420}',
    '',
    ''
  ].join('\n');

  globalThis.fetch = (async (_input, init) => {
    capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return new Response(sseBody, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' }
    });
  }) as typeof fetch;

  try {
    const phases: string[] = [];
    const chunks: string[] = [];
    let finalResult: { translation: string; polishPass?: boolean; cached: boolean; durationMs: number } | null =
      null;

    await streamTranslateText(
      { ...DEFAULT_SETTINGS, tone: 'formal', polishPass: true },
      { text: '你好世界' },
      {
        onPhase: (phase) => phases.push(phase),
        onChunk: (delta) => chunks.push(delta),
        onDone: (payload) => {
          finalResult = payload;
        },
        onError: (err) => assert.fail(err)
      }
    );

    assert.equal(capturedBody.tone, 'formal');
    assert.equal(capturedBody.polishPass, true);
    assert.deepEqual(phases, ['draft', 'polish']);
    assert.deepEqual(chunks, ['Draft ', 'Polished ', 'world!']);
    assert.equal(finalResult?.translation, 'Polished world!');
    assert.equal(finalResult?.polishPass, true);
    assert.equal(finalResult?.cached, false);
    assert.equal(finalResult?.durationMs, 420);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('startDocumentTranslation forwards tone and polishPass parameters', async () => {
  const originalFetch = globalThis.fetch;
  let capturedBody: Record<string, unknown> = {};

  globalThis.fetch = (async (_input, init) => {
    capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return new Response(
      JSON.stringify({
        jobId: 'job-123',
        status: 'queued',
        totalChunks: 1,
        estimatedTokens: 200,
        glossaryVersion: 0
      }),
      { status: 202, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const res = await startDocumentTranslation(
      { ...DEFAULT_SETTINGS, tone: 'technical', polishPass: true },
      { title: 'Spec', text: '系统规格说明' }
    );
    assert.equal(res.jobId, 'job-123');
    assert.equal(capturedBody.tone, 'technical');
    assert.equal(capturedBody.polishPass, true);
    assert.equal(capturedBody.model, undefined);
    assert.equal(capturedBody.llmProvider, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('checkServerHealth sends X-LLM-API-Key in header rather than URL query string', async () => {
  const originalFetch = globalThis.fetch;
  let capturedUrl = '';
  let capturedHeaders: Record<string, string> = {};

  globalThis.fetch = (async (input, init) => {
    capturedUrl = String(input);
    capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
    return new Response(
      JSON.stringify({
        status: 'ok',
        service: 'qwen-translator-server',
        defaultModel: 'gemini-3.5-flash-lite',
        numCtx: 8192,
        chunkRange: { min: 1500, default: 1850, max: 2200 },
        cacheEntries: 0,
        llm: {
          reachable: true,
          provider: 'openai',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
          hasApiKey: true,
          models: ['gemini-3.5-flash-lite']
        }
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const res = await checkServerHealth({
      backendUrl: 'https://qwen-translator-server.onrender.com',
      serverAuthToken: 'render-token-xyz',
      llmBaseUrlOverride: 'https://generativelanguage.googleapis.com/v1beta/openai',
      llmApiKey: 'AIzaSecretOverride',
      llmProvider: 'openai'
    });
    assert.equal(res.defaultModel, 'gemini-3.5-flash-lite');
    assert.ok(!capturedUrl.includes('AIzaSecretOverride'));
    assert.equal(capturedHeaders['X-LLM-API-Key'], 'AIzaSecretOverride');
    assert.equal(capturedHeaders['X-Server-Token'], 'render-token-xyz');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('analyzeChineseDensity detects >=15% CJK or 50+ CJK chars accurately', () => {
  const englishOnly = analyzeChineseDensity(['This is a normal English article with two words: 你好']);
  assert.equal(englishOnly.isChinese, false);

  const mostlyChinese = analyzeChineseDensity(['这是一个测试中文自动检测与实时翻译功能的网页段落。']);
  assert.equal(mostlyChinese.isChinese, true);
  assert.ok(mostlyChinese.ratio > 0.8);

  const mixedWithFiftyCjk = analyzeChineseDensity([
    'English intro header followed by enough Chinese content: '.repeat(4),
    '在本地浏览器扩展中实现自动检测中文页面并优先流式翻译可视区域内容可以大幅提升阅读体验同时减少免费接口速率限制导致的等待时间。'
  ]);
  assert.equal(mixedWithFiftyCjk.isChinese, true);
  assert.ok(mixedWithFiftyCjk.cjkCount >= 50);
});

test('hashParagraphKey produces deterministic tone-isolated cache keys', () => {
  const k1 = hashParagraphKey('natural', '第一段   测试内容');
  const k2 = hashParagraphKey('natural', '第一段 测试内容');
  const k3 = hashParagraphKey('formal', '第一段 测试内容');
  assert.equal(k1, k2);
  assert.notEqual(k1, k3);
});

test('streamTranslateBatch parses SSE block and done events', async () => {
  const originalFetch = globalThis.fetch;
  const sseBody = [
    'event: block',
    'data: {"id":"q0","translation":"Streamed paragraph 0.","cached":false}',
    '',
    'event: block',
    'data: {"id":"q1","translation":"Cached paragraph 1.","cached":true}',
    '',
    'event: done',
    'data: {"totalBlocks":2,"translatedCount":2,"cachedCount":1,"durationMs":95}',
    '',
    ''
  ].join('\n');

  globalThis.fetch = (async () =>
    new Response(sseBody, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' }
    })) as typeof fetch;

  try {
    const received: Array<{ id: string; translation: string; cached: boolean }> = [];
    let doneSummary: { totalBlocks: number; cachedCount: number } | null = null;

    await streamTranslateBatch(
      DEFAULT_SETTINGS,
      {
        blocks: [
          { id: 'q0', text: '段落零' },
          { id: 'q1', text: '段落一' }
        ]
      },
      {
        onBlock: (b) => received.push(b),
        onDone: (summary) => {
          doneSummary = summary;
        },
        onError: (err) => assert.fail(err)
      }
    );

    assert.equal(received.length, 2);
    assert.equal(received[0].translation, 'Streamed paragraph 0.');
    assert.equal(received[1].cached, true);
    assert.equal(doneSummary?.totalBlocks, 2);
    assert.equal(doneSummary?.cachedCount, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('built Chromium and Firefox MV3 manifests exist and pass structural checks', () => {
  const chromeManifestPath = path.join(extRoot, 'dist', 'manifest.json');
  const firefoxManifestPath = path.join(extRoot, 'dist-firefox', 'manifest.json');

  assert.ok(fs.existsSync(chromeManifestPath), 'dist/manifest.json must exist after build');
  assert.ok(fs.existsSync(firefoxManifestPath), 'dist-firefox/manifest.json must exist after build');

  const chromeManifest = JSON.parse(fs.readFileSync(chromeManifestPath, 'utf8'));
  assert.equal(chromeManifest.manifest_version, 3);
  assert.equal(chromeManifest.background.service_worker, 'background.js');
  assert.equal(chromeManifest.background.scripts, undefined);
  assert.equal(chromeManifest.side_panel.default_path, 'sidepanel.html');

  const firefoxManifest = JSON.parse(fs.readFileSync(firefoxManifestPath, 'utf8'));
  assert.equal(firefoxManifest.manifest_version, 3);
  assert.deepEqual(firefoxManifest.background.scripts, ['background.js']);
  assert.equal(firefoxManifest.background.service_worker, undefined);
  assert.ok(firefoxManifest.browser_specific_settings?.gecko?.id);
  assert.ok(firefoxManifest.browser_specific_settings?.gecko_android?.strict_min_version);

  for (const dir of ['dist', 'dist-firefox']) {
    for (const file of ['popup.html', 'sidepanel.html', 'background.js', 'content.js', 'icons/icon-128.png']) {
      assert.ok(fs.existsSync(path.join(extRoot, dir, file)), `${dir}/${file} missing`);
    }
  }
});
