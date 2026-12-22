const CJK_REGEX = /[\u3000-\u303F\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/;

/**
 * Fast, conservative token estimator tailored for Qwen2.5 BPE on Chinese + English/Markdown text.
 * Slightly overestimates CJK token density (~0.85 tok/CJK char) so chunks never exceed 8192 num_ctx.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;

  let cjkChars = 0;
  let newlines = 0;
  let otherChars = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\n') {
      newlines++;
    } else if (CJK_REGEX.test(ch)) {
      cjkChars++;
    } else {
      otherChars++;
    }
  }

  return Math.max(1, Math.ceil(cjkChars * 0.85 + otherChars * 0.32 + newlines * 0.5));
}

export function containsChinese(text: string): boolean {
  return /[\u3400-\u4DBF\u4E00-\u9FFF]/.test(text);
}
