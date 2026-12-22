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
    [data-qwen-translated="true"] {
      transition: opacity 160ms ease;
    }
  `;
  document.head.appendChild(style);
}

export function applyTranslatedBlocks(
  blocks: TranslatedBlock[],
  mode: PageRenderMode = 'english'
): PageRenderMode {
  ensureInPlaceStyles();

  for (const block of blocks) {
    const el = document.querySelector(`[${BLOCK_ATTR}="${CSS.escape(block.id)}"]`);
    if (!el || !(el instanceof HTMLElement)) continue;

    if (!snapshots.has(block.id)) {
      snapshots.set(block.id, {
        originalHtml: el.innerHTML,
        originalText: el.textContent ?? block.original,
        translation: block.translation
      });
    } else {
      const existing = snapshots.get(block.id)!;
      existing.translation = block.translation;
    }
  }

  return setPageRenderMode(mode);
}

export function setPageRenderMode(mode: PageRenderMode): PageRenderMode {
  ensureInPlaceStyles();
  currentMode = mode;

  for (const [id, snap] of snapshots.entries()) {
    const el = document.querySelector(`[${BLOCK_ATTR}="${CSS.escape(id)}"]`);
    if (!el || !(el instanceof HTMLElement)) continue;

    if (!snap.translation.trim()) continue;

    if (mode === 'original') {
      el.innerHTML = snap.originalHtml;
      el.removeAttribute('data-qwen-translated');
    } else if (mode === 'english') {
      el.textContent = snap.translation;
      el.setAttribute('data-qwen-translated', 'english');
    } else {
      el.innerHTML = snap.originalHtml;
      const transEl = document.createElement('span');
      transEl.className = 'qwen-bilingual-trans';
      transEl.textContent = snap.translation;
      el.appendChild(transEl);
      el.setAttribute('data-qwen-translated', 'bilingual');
    }
  }

  return currentMode;
}

export function restoreOriginalPage(): void {
  setPageRenderMode('original');
}

export function hasAppliedTranslations(): boolean {
  return snapshots.size > 0;
}

export function getCurrentPageRenderMode(): PageRenderMode {
  return currentMode;
}
