import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractTrailingSentences,
  mergeGlossary,
  selectPromptGlossary
} from '../src/pipeline/glossary.js';
import {
  buildChunkTranslationMessages,
  parseChunkModelOutput,
  parseTranslatedBlocks
} from '../src/pipeline/prompts.js';

test('mergeGlossary respects locked terms unless overrideLocked is true', () => {
  const glossary: Record<string, string> = { 量子计算: 'Quantum Computing' };
  const locked = new Set<string>(['量子计算']);

  const autoAttempt = mergeGlossary(glossary, locked, {
    量子计算: 'Quantum Calculation',
    大模型: 'Large Language Model'
  });

  assert.equal(glossary['量子计算'], 'Quantum Computing');
  assert.equal(glossary['大模型'], 'Large Language Model');
  assert.equal(autoAttempt.addedCount, 1);

  mergeGlossary(
    glossary,
    locked,
    { 量子计算: 'Quantum Computation' },
    { lockIncoming: true, overrideLocked: true }
  );
  assert.equal(glossary['量子计算'], 'Quantum Computation');
});

test('selectPromptGlossary prioritizes locked and in-chunk terms', () => {
  const glossary = {
    无关术语: 'Irrelevant Term',
    千问模型: 'Qwen Model',
    显存优化: 'VRAM Optimization'
  };
  const locked = new Set(['显存优化']);
  const selected = selectPromptGlossary(glossary, locked, '本文介绍千问模型的本地推理。', 2);
  assert.ok('千问模型' in selected);
  assert.ok('显存优化' in selected);
  assert.ok(!('无关术语' in selected));
});

test('extractTrailingSentences keeps 2-3 sentences and handles abbreviations', () => {
  const text =
    'Dr. Zhang proposed a new architecture. It reduces memory by 50%. The model ran cleanly on 6 GB VRAM. Users saw immediate gains!';
  const sentences = extractTrailingSentences(text, 3);
  assert.equal(sentences.length, 3);
  assert.equal(sentences[0], 'It reduces memory by 50%.');
  assert.equal(sentences[2], 'Users saw immediate gains!');
});

test('parseChunkModelOutput separates translation and <GLOSSARY_JSON>', () => {
  const raw = `## Chapter 1

This is the translated paragraph.

<GLOSSARY_JSON>
\`\`\`json
{"通义千问": "Qwen", "张伟": "Zhang Wei"}
\`\`\`
</GLOSSARY_JSON>`;

  const parsed = parseChunkModelOutput(raw);
  assert.equal(parsed.translation, '## Chapter 1\n\nThis is the translated paragraph.');
  assert.deepEqual(parsed.extractedGlossary, {
    通义千问: 'Qwen',
    张伟: 'Zhang Wei'
  });
});

test('parseTranslatedBlocks aligns @@id@@ blocks and handles prompt context injection', () => {
  const msgs = buildChunkTranslationMessages({
    chunkText: '@@b0@@\n标题\n\n@@b1@@\n内容',
    chunkIndex: 1,
    totalChunks: 3,
    hasBlockMarkers: true,
    glossary: { 千问: 'Qwen' },
    previousSentences: ['Previous sentence one.', 'Previous sentence two.']
  });

  assert.ok(msgs[0].content.includes('千问 => Qwen'));
  assert.ok(msgs[0].content.includes('Previous sentence one.'));

  const aligned = parseTranslatedBlocks('@@b0@@\nTitle\n\n@@b1@@\nContent body', [
    { id: 'b0', tag: 'h2', text: '标题' },
    { id: 'b1', tag: 'p', text: '内容' }
  ]);
  assert.equal(aligned[0].translation, 'Title');
  assert.equal(aligned[1].translation, 'Content body');
});
