const CJK_GLOBAL_REGEX = /[\u4e00-\u9fff]/g;
const NON_WHITESPACE_REGEX = /\S/g;

const DETECTOR_SKIP_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'INPUT',
  'TEXTAREA',
  'CODE',
  'PRE',
  'SVG',
  'CANVAS',
  'SELECT',
  'OPTION'
]);

export interface ChineseDetectionResult {
  cjkCount: number;
  nonWhitespaceCount: number;
  ratio: number;
  isChinese: boolean;
}

/**
 * Pure heuristic: triggers if CJK density >= 15% (with >= 15 chars) or >= 50 CJK chars overall.
 */
export function analyzeChineseDensity(samples: string[]): ChineseDetectionResult {
  let cjkCount = 0;
  let nonWhitespaceCount = 0;

  for (const sample of samples) {
    if (!sample) continue;
    const cjkMatches = sample.match(CJK_GLOBAL_REGEX);
    if (cjkMatches) cjkCount += cjkMatches.length;

    const nwMatches = sample.match(NON_WHITESPACE_REGEX);
    if (nwMatches) nonWhitespaceCount += nwMatches.length;
  }

  const ratio = nonWhitespaceCount > 0 ? cjkCount / nonWhitespaceCount : 0;
  const isChinese = cjkCount >= 50 || (ratio >= 0.15 && cjkCount >= 15);

  return {
    cjkCount,
    nonWhitespaceCount,
    ratio,
    isChinese
  };
}

function hasIgnoredAncestor(el: Element | null): boolean {
  let curr: Element | null = el;
  while (curr && curr !== document.documentElement) {
    if (DETECTOR_SKIP_TAGS.has(curr.tagName)) return true;
    if (curr.id === 'qwen-translator-root' || curr.hasAttribute('data-qwen-ui')) return true;
    if (curr.hasAttribute('contenteditable') && curr.getAttribute('contenteditable') !== 'false') {
      return true;
    }
    curr = curr.parentElement;
  }
  return false;
}

/**
 * Samples visible DOM text nodes (ignoring code/inputs/scripts/hidden nodes)
 * to determine if the current page is predominantly Chinese.
 */
export function detectPageChinese(maxSamples = 500): ChineseDetectionResult {
  const root = document.body;
  if (!root) {
    return { cjkCount: 0, nonWhitespaceCount: 0, ratio: 0, isChinese: false };
  }

  const samples: string[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);

  let node = walker.nextNode();
  while (node && samples.length < maxSamples) {
    const parent = node.parentElement;
    const text = node.nodeValue?.trim() ?? '';
    if (text && parent && !hasIgnoredAncestor(parent)) {
      const style = window.getComputedStyle(parent);
      if (style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0') {
        samples.push(text);
      }
    }
    node = walker.nextNode();
  }

  return analyzeChineseDensity(samples);
}
