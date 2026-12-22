import type { PageRenderMode, TranslatedBlock } from '../shared/types';
import { BLOCK_ATTR } from './domExtractor';

interface StoredBlockSnapshot {
  originalHtml: string;
  originalText: string;
  translation: string;
}

const snapshots = new Map<string, StoredBlockSnapshot>();
let currentMode: PageRenderMode = 'original';

const STYLE_TAG_ID = 'qwen-inplace-styles';

function ensureInPlaceStyles() {
  if (document.getElementById(STYLE_TAG_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_TAG_ID;
  style.textContent = `
    .qwen-bilingual-trans {
      display: block;
      margin-top: 6px;
      padding: 8px 12px;
      border-left: 3px solid #38bdf8;
      background: rgba(15, 23, 42, 0.05);
      border-radius: 0 8px 8px 0;
      font-size: 0.94em;
      line-height: 1.55;
      color: inherit;
    }
    @media (prefers-color-scheme: dark) {
      .qwen-bilingual-trans {
        background: rgba(248, 250, 252, 0.07);
        border-left-color: #60a5fa;
      }
    }
    [data-translated="true"] {
      transition: opacity 150ms ease;
    }
  `;
  document.head.appendChild(style);
}

function renderSingleElement(el: HTMLElement, snap: StoredBlockSnapshot, mode: PageRenderMode): void {
  if (!snap.translation.trim()) return;

  if (mode === 'original') {
    el.innerHTML = snap.originalHtml;
    el.removeAttribute('data-qwen-translated');
    el.setAttribute('data-translated', 'original');
  } else if (mode === 'english') {
    el.textContent = snap.translation;
    el.setAttribute('data-qwen-translated', 'english');
    el.setAttribute('data-translated', 'true');
  } else {
    el.innerHTML = snap.originalHtml;
    const transEl = document.createElement('span');
    transEl.className = 'qwen-bilingual-trans';
    transEl.setAttribute('data-translated', 'true');
    transEl.textContent = snap.translation;
    el.appendChild(transEl);
    el.setAttribute('data-qwen-translated', 'bilingual');
    el.setAttribute('data-translated', 'true');
  }
}

export function applyTranslatedBlocks(
  blocks: TranslatedBlock[],
  mode: PageRenderMode = 'english'
): PageRenderMode {
  ensureInPlaceStyles();
  currentMode = mode;

  for (const block of blocks) {
    const el = document.querySelector(`[${BLOCK_ATTR}="${CSS.escape(block.id)}"]`);
    if (!el || !(el instanceof HTMLElement)) continue;

    let snap = snapshots.get(block.id);
    if (!snap) {
      snap = {
        originalHtml: el.innerHTML,
        originalText: el.textContent ?? block.original,
        translation: block.translation
      };
      snapshots.set(block.id, snap);
    } else {
      snap.translation = block.translation;
    }

    el.removeAttribute('data-qwen-translating');
    renderSingleElement(el, snap, mode);
  }

  return currentMode;
}

export function setPageRenderMode(mode: PageRenderMode): PageRenderMode {
  ensureInPlaceStyles();
  currentMode = mode;

  for (const [id, snap] of snapshots.entries()) {
    const el = document.querySelector(`[${BLOCK_ATTR}="${CSS.escape(id)}"]`);
    if (!el || !(el instanceof HTMLElement)) continue;
    renderSingleElement(el, snap, mode);
  }

  return currentMode;
}

export function restoreOriginalPage(): void {
  setPageRenderMode('original');
}

export function resetAllTranslatedMarkers(): void {
  restoreOriginalPage();
  snapshots.clear();
  document
    .querySelectorAll(`[${BLOCK_ATTR}], [data-translated], [data-qwen-translating]`)
    .forEach((el) => {
      el.removeAttribute(BLOCK_ATTR);
      el.removeAttribute('data-translated');
      el.removeAttribute('data-qwen-translated');
      el.removeAttribute('data-qwen-translating');
    });
}

export function hasAppliedTranslations(): boolean {
  return snapshots.size > 0;
}

export function getCurrentPageRenderMode(): PageRenderMode {
  return currentMode;
}
