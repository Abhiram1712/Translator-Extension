import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkServerHealth, startDocumentTranslation, streamTranslateText } from '../src/shared/api.ts';
import { DEFAULT_SETTINGS } from '../src/shared/types.ts';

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
      backendUrl: 'http://localhost:8787',
      llmBaseUrlOverride: 'https://generativelanguage.googleapis.com/v1beta/openai',
      llmApiKey: 'AIzaSecretOverride',
      llmProvider: 'openai'
    });
    assert.equal(res.defaultModel, 'gemini-3.5-flash-lite');
    assert.ok(!capturedUrl.includes('AIzaSecretOverride'));
    assert.equal(capturedHeaders['X-LLM-API-Key'], 'AIzaSecretOverride');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('API client attaches X-Server-Token header when serverAuthToken is set', async () => {
  const originalFetch = globalThis.fetch;
  const capturedHeadersList: Array<Record<string, string>> = [];

  globalThis.fetch = (async (_input, init) => {
    capturedHeadersList.push((init?.headers ?? {}) as Record<string, string>);
    return new Response(
      JSON.stringify({
        status: 'ok',
        runtime: 'cloudflare-worker',
        service: 'qwen-translator-server',
        defaultModel: 'gemini-3.5-flash-lite',
        authRequired: true,
        numCtx: 8192,
        chunkRange: { min: 1500, default: 1850, max: 2200 },
        llm: { reachable: true, provider: 'openai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', models: [] },
        jobId: 'job-auth',
        totalChunks: 1,
        estimatedTokens: 50,
        glossaryVersion: 0
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    await checkServerHealth({
      backendUrl: 'https://translator-extension.poshamabhiram.workers.dev',
      serverAuthToken: 'secretkey',
      llmBaseUrlOverride: '',
      llmApiKey: '',
      llmProvider: 'server'
    });
    await startDocumentTranslation(
      { ...DEFAULT_SETTINGS, serverAuthToken: 'secretkey' },
      { text: '测试文档' }
    );

    assert.equal(capturedHeadersList[0]['X-Server-Token'], 'secretkey');
    assert.equal(capturedHeadersList[1]['X-Server-Token'], 'secretkey');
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
