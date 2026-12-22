import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { TranslationCache, buildCacheKey, hashText } from '../src/cache/cache.js';

test('TranslationCache keys by chunkHash + tone + polishPass + glossaryVersion and persists to disk', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-cache-test-'));
  const cacheFile = path.join(tmpDir, 'cache.json');

  try {
    const cache = new TranslationCache(cacheFile, 100);
    await cache.init();

    const chunkHash = hashText('测试文本');
    const keyNatural = buildCacheKey({
      kind: 'chunk',
      model: 'qwen2.5:7b-instruct-q4_K_M',
      tone: 'natural',
      polishPass: false,
      chunkHash,
      glossaryVersion: 0
    });
    const keyFormal = buildCacheKey({
      kind: 'chunk',
      model: 'qwen2.5:7b-instruct-q4_K_M',
      tone: 'formal',
      polishPass: false,
      chunkHash,
      glossaryVersion: 0
    });
    const keyNaturalPolished = buildCacheKey({
      kind: 'chunk',
      model: 'qwen2.5:7b-instruct-q4_K_M',
      tone: 'natural',
      polishPass: true,
      chunkHash,
      glossaryVersion: 0
    });
    const keyV1 = buildCacheKey({
      kind: 'chunk',
      model: 'qwen2.5:7b-instruct-q4_K_M',
      tone: 'natural',
      polishPass: false,
      chunkHash,
      glossaryVersion: 1
    });

    assert.notEqual(keyNatural, keyFormal);
    assert.notEqual(keyNatural, keyNaturalPolished);
    assert.notEqual(keyNatural, keyV1);

    cache.set(keyNatural, {
      translation: 'Test text v0',
      model: 'qwen2.5:7b-instruct-q4_K_M',
      tone: 'natural',
      polishPass: false,
      glossaryVersion: 0,
      chunkHash,
      createdAt: Date.now()
    });
    await cache.flush();

    const reloaded = new TranslationCache(cacheFile, 100);
    await reloaded.init();
    assert.equal(reloaded.get(keyNatural)?.translation, 'Test text v0');
    assert.equal(reloaded.get(keyFormal), undefined);
    assert.equal(reloaded.get(keyNaturalPolished), undefined);
    assert.equal(reloaded.get(keyV1), undefined);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
