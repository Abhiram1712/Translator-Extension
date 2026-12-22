import type { DocumentBlockInput, ExtractedPagePayload } from '../shared/types';

export const BLOCK_ATTR = 'data-qwen-block-id';

const SKIP_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'SVG',
  'CANVAS',
  'NAV',
  'FOOTER',
  'HEADER',
  'ASIDE',
  'IFRAME',
  'BUTTON',
  'INPUT',
  'TEXTAREA',
  'SELECT',
  'OPTION'
]);

const TARGET_BLOCK_SELECTOR =
  'h1, h2, h3, h4, h5, h6, p, li, blockquote, figcaption, dt, dd, td, th';

const CJK_CHAR_REGEX = /[\u3400-\u4DBF\u4E00-\u9FFF]/;

function isElementVisible(el: Element): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.closest('#qwen-translator-root, [data-qwen-ui="true"]')) return false;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
    return false;
  }
  return true;
}

function shouldSkipAncestor(el: Element): boolean {
  let curr: Element | null = el;
  while (curr && curr !== document.body) {
    if (SKIP_TAGS.has(curr.tagName)) return true;
    const role = curr.getAttribute('role')?.toLowerCase();
    if (role === 'navigation' || role === 'banner' || role === 'contentinfo') {
      return true;
    }
    curr = curr.parentElement;
  }
  return false;
}

function pickContentRoot(): Element {
  const candidates = Array.from(
    document.querySelectorAll('article, main, [role="main"], .article-content, .post-content')
  );
  let best: Element | null = null;
  let bestScore = 0;

  for (const el of candidates) {
    const text = el.textContent?.trim() ?? '';
    if (text.length > bestScore && CJK_CHAR_REGEX.test(text)) {
      bestScore = text.length;
      best = el;
    }
  }

  return bestScore > 120 && best ? best : document.body;
}

/**
 * Extracts readable DOM blocks (headings, paragraphs, lists, quotes) and tags each element
 * with data-qwen-block-id so translated paragraphs can be swapped or toggled in-place.
 */
export function extractReadableDomBlocks(): ExtractedPagePayload {
  const root = pickContentRoot();
  const candidates = Array.from(root.querySelectorAll(TARGET_BLOCK_SELECTOR));

  const seenElements = new Set<Element>();
  const blocks: DocumentBlockInput[] = [];
  let totalChars = 0;

  for (const el of candidates) {
    if (!isElementVisible(el) || shouldSkipAncestor(el)) continue;

    // Avoid duplicating nested elements (e.g. a <p> inside an <li> — prefer the inner <p>)
    const hasChildBlock = el.querySelector(TARGET_BLOCK_SELECTOR);
    if (hasChildBlock) continue;

    const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!text || text.length < 2) continue;

    // Skip pure symbols/numbers without letters or Chinese characters
    if (!CJK_CHAR_REGEX.test(text) && !/[a-zA-Z]/.test(text)) continue;

    // For very short UI labels without CJK, skip noise
    if (!CJK_CHAR_REGEX.test(text) && text.length < 15 && !/^h[1-6]$/i.test(el.tagName)) {
      continue;
    }

    if (seenElements.has(el)) continue;
    seenElements.add(el);

    const id = `b${blocks.length}`;
    el.setAttribute(BLOCK_ATTR, id);
    blocks.push({
      id,
      tag: el.tagName.toLowerCase(),
      text
    });
    totalChars += text.length;
  }

  // Fallback for sites built entirely out of nested <div>s without <p> tags
  if (blocks.length === 0) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let node = walker.nextNode();
    while (node) {
      if (node instanceof HTMLElement && isElementVisible(node) && !shouldSkipAncestor(node)) {
        const hasBlockChild = Array.from(node.children).some((c) =>
          ['DIV', 'P', 'SECTION', 'ARTICLE', 'UL', 'OL', 'TABLE'].includes(c.tagName)
        );
        if (!hasBlockChild) {
          const text = (node.textContent ?? '').replace(/\s+/g, ' ').trim();
          if (text.length >= 6 && CJK_CHAR_REGEX.test(text)) {
            const id = `b${blocks.length}`;
            node.setAttribute(BLOCK_ATTR, id);
            blocks.push({ id, tag: node.tagName.toLowerCase(), text });
            totalChars += text.length;
          }
        }
      }
      node = walker.nextNode();
    }
  }

  return {
    title: document.title || 'Webpage Document',
    url: window.location.href,
    blocks,
    totalChars
  };
}
