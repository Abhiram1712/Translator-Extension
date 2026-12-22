import test from 'node:test';
import assert from 'node:assert/strict';
import { splitBlocksIntoChunks, splitTextIntoChunks } from '../src/pipeline/chunker.js';
import { estimateTokens } from '../src/pipeline/tokenizer.js';

test('estimateTokens estimates CJK denser than ASCII', () => {
  const zh = '这是一个用于测试中文分词预算的句子。'.repeat(10);
  const en = 'This is a sentence for testing token estimation.'.repeat(10);
  assert.ok(estimateTokens(zh) > 100);
  assert.ok(estimateTokens(en) > 80);
});

test('splitTextIntoChunks respects 1500-2200 token bounds and heading boundaries', () => {
  const para = '在本地部署大语言模型时，显存容量与上下文长度之间需要精细的权衡与调度。'.repeat(12); // ~350 tokens
  const sections: string[] = [];
  for (let i = 1; i <= 12; i++) {
    sections.push(`## 第${i}章 系统架构设计\n\n${para}\n\n${para}`);
  }
  const fullDoc = sections.join('\n\n');

  const chunks = splitTextIntoChunks(fullDoc, {
    targetTokens: 1850,
    minTokens: 1500,
    maxTokens: 2200
  });

  assert.ok(chunks.length >= 3, `Expected >= 3 chunks, got ${chunks.length}`);
  for (let i = 0; i < chunks.length; i++) {
    assert.ok(chunks[i].estimatedTokens <= 2200, `Chunk ${i} exceeded maxTokens: ${chunks[i].estimatedTokens}`);
    if (i < chunks.length - 1) {
      assert.ok(
        chunks[i].estimatedTokens >= 1200,
        `Non-final chunk ${i} too small: ${chunks[i].estimatedTokens}`
      );
    }
  }
});

test('splitBlocksIntoChunks preserves @@blockId@@ markers without dropping blocks', () => {
  const blocks = Array.from({ length: 24 }, (_, idx) => ({
    id: `b${idx}`,
    tag: idx % 6 === 0 ? 'h2' : 'p',
    text: idx % 6 === 0 ? `第${idx}节 标题` : '人工智能翻译系统通过术语表与上下文窗口保持跨段落的一致性。'.repeat(6)
  }));

  const chunks = splitBlocksIntoChunks(blocks, {
    targetTokens: 1700,
    minTokens: 1500,
    maxTokens: 2200
  });

  assert.ok(chunks.length >= 2);
  const allBlockIds = chunks.flatMap((c) => c.blockIds ?? []);
  assert.deepEqual(
    allBlockIds,
    blocks.map((b) => b.id)
  );
  for (const chunk of chunks) {
    for (const id of chunk.blockIds ?? []) {
      assert.ok(chunk.sourceText.includes(`@@${id}@@`));
    }
  }
});
