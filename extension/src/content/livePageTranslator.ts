import { getExtensionApi } from '../shared/browser';
import { getEffectiveSiteRule } from '../shared/storage';
import type { ExtensionSettings, PageRenderMode, TranslatedBlock } from '../shared/types';
import { detectPageChinese } from './detector';
import { BLOCK_ATTR } from './domExtractor';
import {
  applyTranslatedBlocks,
  getCurrentPageRenderMode,
  restoreOriginalPage,
  setPageRenderMode
} from './inPlaceRenderer';
import { ParagraphCache } from './paragraphCache';

const CJK_REGEX = /[\u4e00-\u9fff]/;
const SKIP_ANCESTOR_TAGS = new Set([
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
  'OPTION',
  'CODE',
  'PRE'
]);

const TARGET_SELECTOR = 'h1, h2, h3, h4, h5, h6, p, li, blockquote, figcaption, dt, dd, td, th';
const MAX_BATCH_ESTIMATED_TOKENS = 1750;
const MAX_BATCH_BLOCKS = 24;
const MUTATION_DEBOUNCE_MS = 650;

export interface LiveTranslationStatus {
  active: boolean;
  running: boolean;
  offline: boolean;
  completedBlocks: number;
  totalBlocks: number;
  mode: PageRenderMode;
  dismissed: boolean;
}

interface PendingBlock {
  id: string;
  tag: string;
  text: string;
  el: HTMLElement;
  estimatedTokens: number;
}

function estimateBlockTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    if (CJK_REGEX.test(text[i])) cjk++;
    else other++;
  }
  return Math.max(4, Math.ceil(cjk * 0.9 + other * 0.35) + 8);
}

function hasSkippedAncestor(el: Element): boolean {
  let curr: Element | null = el;
  while (curr && curr !== document.body) {
    if (SKIP_ANCESTOR_TAGS.has(curr.tagName)) return true;
    if (curr.id === 'qwen-translator-root' || curr.hasAttribute('data-qwen-ui')) return true;
    if (curr.hasAttribute('data-translated') || curr.hasAttribute('data-qwen-translated')) {
      return true;
    }
    if (curr.hasAttribute('contenteditable') && curr.getAttribute('contenteditable') !== 'false') {
      return true;
    }
    const role = curr.getAttribute('role')?.toLowerCase();
    if (role === 'navigation' || role === 'banner' || role === 'contentinfo') {
      return true;
    }
    curr = curr.parentElement;
  }
  return false;
}

function isVisibleElement(el: HTMLElement): boolean {
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
    return false;
  }
  return true;
}

/**
 * Coordinates automatic Chinese detection, viewport-first IntersectionObserver batching,
 * SSE incremental DOM replacement, SPA MutationObserver, and 0 ms local paragraph caching.
 */
export class LivePageTranslator {
  private settings: ExtensionSettings;
  private readonly cache = new ParagraphCache();
  private readonly onStatus: (status: LiveTranslationStatus) => void;

  private status: LiveTranslationStatus = {
    active: false,
    running: false,
    offline: false,
    completedBlocks: 0,
    totalBlocks: 0,
    mode: 'english',
    dismissed: false
  };

  private blockCounter = 0;
  private started = false;
  private pausedToOriginal = false;
  private activePort: chrome.runtime.Port | null = null;
  private intersectionObserver: IntersectionObserver | null = null;
  private mutationObserver: MutationObserver | null = null;
  private mutationTimer: number | null = null;
  private batchScheduleTimer: number | null = null;
  private lastUrl = '';

  private readonly pendingById = new Map<string, PendingBlock>();
  private readonly visibleQueue: string[] = [];
  private readonly offscreenQueue: string[] = [];
  private isStreamingBatch = false;

  constructor(
    initialSettings: ExtensionSettings,
    onStatus: (status: LiveTranslationStatus) => void
  ) {
    this.settings = initialSettings;
    this.onStatus = onStatus;
    this.lastUrl = window.location.href;
  }

  private emitStatus(patch?: Partial<LiveTranslationStatus>): void {
    if (patch) {
      this.status = { ...this.status, ...patch };
    }
    this.onStatus({ ...this.status });
  }

  async startIfEligible(force = false): Promise<void> {
    await this.cache.init();

    const hostname = window.location.hostname.toLowerCase();
    const rule = getEffectiveSiteRule(this.settings, hostname);

    if (!force) {
      if (rule === 'never') return;
      if (!this.settings.autoTranslatePages && rule !== 'always') return;
    }

    const detection = detectPageChinese();
    if (!detection.isChinese && !force && rule !== 'always') {
      return;
    }

    if (rule === 'always' && detection.cjkCount < 2 && !force) {
      return;
    }

    this.pausedToOriginal = false;
    const preferredMode: PageRenderMode =
      this.settings.pageDisplayMode === 'bilingual' ? 'bilingual' : 'english';

    this.started = true;
    this.emitStatus({
      active: true,
      offline: false,
      dismissed: false,
      mode: preferredMode
    });

    this.setupObservers();
    this.scanAndQueueBlocks();
  }

  async handleSettingsUpdate(nextSettings: ExtensionSettings): Promise<void> {
    const prevTone = this.settings.tone;
    const prevMode = this.settings.pageDisplayMode;
    this.settings = nextSettings;

    const hostname = window.location.hostname.toLowerCase();
    const rule = getEffectiveSiteRule(nextSettings, hostname);

    if (rule === 'never' || (!nextSettings.autoTranslatePages && rule !== 'always')) {
      if (this.started) {
        this.stopAndRestore();
      }
      return;
    }

    if (!this.started) {
      await this.startIfEligible(false);
      return;
    }

    if (prevMode !== nextSettings.pageDisplayMode && !this.pausedToOriginal) {
      const nextRender: PageRenderMode =
        nextSettings.pageDisplayMode === 'bilingual' ? 'bilingual' : 'english';
      setPageRenderMode(nextRender);
      this.emitStatus({ mode: nextRender });
    }

    if (prevTone !== nextSettings.tone) {
      // Allow newly scanned content to use updated tone
      this.scanAndQueueBlocks();
    }
  }

  toggleOriginalMode(): void {
    if (!this.started) return;
    if (getCurrentPageRenderMode() === 'original') {
      this.pausedToOriginal = false;
      const targetMode: PageRenderMode =
        this.settings.pageDisplayMode === 'bilingual' ? 'bilingual' : 'english';
      setPageRenderMode(targetMode);
      this.emitStatus({ mode: targetMode });
      this.scheduleBatchFlush(30);
    } else {
      this.pausedToOriginal = true;
      restoreOriginalPage();
      this.emitStatus({ mode: 'original' });
    }
  }

  retryOffline(): void {
    this.emitStatus({ offline: false, dismissed: false });
    this.scheduleBatchFlush(20);
  }

  dismissPill(): void {
    this.emitStatus({ dismissed: true });
  }

  stopAndRestore(): void {
    this.teardownObservers();
    this.activePort?.disconnect();
    this.activePort = null;
    this.isStreamingBatch = false;
    this.pendingById.clear();
    this.visibleQueue.length = 0;
    this.offscreenQueue.length = 0;
    this.started = false;
    this.pausedToOriginal = false;
    restoreOriginalPage();
    this.emitStatus({
      active: false,
      running: false,
      offline: false,
      completedBlocks: 0,
      totalBlocks: 0,
      mode: 'original'
    });
  }

  private setupObservers(): void {
    if (!this.intersectionObserver && typeof IntersectionObserver !== 'undefined') {
      this.intersectionObserver = new IntersectionObserver(
        (entries) => {
          let promoted = false;
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const id = (entry.target as HTMLElement).getAttribute(BLOCK_ATTR);
            if (!id || !this.pendingById.has(id)) continue;

            // Promote intersecting element from offscreen queue to visible priority queue
            const offIdx = this.offscreenQueue.indexOf(id);
            if (offIdx !== -1) {
              this.offscreenQueue.splice(offIdx, 1);
            }
            if (!this.visibleQueue.includes(id)) {
              this.visibleQueue.push(id);
              promoted = true;
            }
            this.intersectionObserver?.unobserve(entry.target);
          }

          if (promoted) {
            this.scheduleBatchFlush(65);
          }
        },
        {
          root: null,
          rootMargin: '250px 0px',
          threshold: 0.01
        }
      );
    }

    if (!this.mutationObserver && document.body) {
      this.mutationObserver = new MutationObserver((mutations) => {
        const hasRelevantMutation = mutations.some((m) => {
          if (m.target instanceof Element) {
            if (
              m.target.closest(
                '#qwen-translator-root, [data-qwen-ui="true"], [data-translated="true"], .qwen-bilingual-trans'
              )
            ) {
              return false;
            }
          }
          return m.addedNodes.length > 0;
        });

        if (!hasRelevantMutation) return;

        if (this.mutationTimer !== null) {
          window.clearTimeout(this.mutationTimer);
        }
        this.mutationTimer = window.setTimeout(() => {
          this.mutationTimer = null;
          if (!this.started) return;
          if (window.location.href !== this.lastUrl) {
            this.lastUrl = window.location.href;
          }
          this.scanAndQueueBlocks();
        }, MUTATION_DEBOUNCE_MS);
      });

      this.mutationObserver.observe(document.body, {
        childList: true,
        subtree: true
      });
    }
  }

  private teardownObservers(): void {
    this.intersectionObserver?.disconnect();
    this.intersectionObserver = null;
    this.mutationObserver?.disconnect();
    this.mutationObserver = null;
    if (this.mutationTimer !== null) {
      window.clearTimeout(this.mutationTimer);
      this.mutationTimer = null;
    }
    if (this.batchScheduleTimer !== null) {
      window.clearTimeout(this.batchScheduleTimer);
      this.batchScheduleTimer = null;
    }
  }

  private scanAndQueueBlocks(): void {
    if (!document.body) return;

    const candidates = Array.from(document.body.querySelectorAll(TARGET_SELECTOR));
    const discovered: PendingBlock[] = [];
    const seen = new Set<Element>();

    const registerCandidate = (el: HTMLElement) => {
      if (seen.has(el)) return;
      if (el.hasAttribute('data-translated') || el.hasAttribute('data-qwen-translating')) return;
      if (!isVisibleElement(el) || hasSkippedAncestor(el)) return;

      const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (!text || text.length < 2 || !CJK_REGEX.test(text)) return;

      seen.add(el);
      const id = el.getAttribute(BLOCK_ATTR) || `q${this.blockCounter++}`;
      el.setAttribute(BLOCK_ATTR, id);

      discovered.push({
        id,
        tag: el.tagName.toLowerCase(),
        text,
        el,
        estimatedTokens: estimateBlockTokens(text)
      });
    };

    for (const candidate of candidates) {
      if (!(candidate instanceof HTMLElement)) continue;
      if (candidate.querySelector(TARGET_SELECTOR)) continue;
      registerCandidate(candidate);
    }

    // Fallback for SPA feeds built with nested leaf <div>/<span> blocks
    if (discovered.length === 0) {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
      let node = walker.nextNode();
      while (node) {
        if (node instanceof HTMLElement && !hasSkippedAncestor(node) && isVisibleElement(node)) {
          const hasChildBlock = Array.from(node.children).some((c) =>
            ['DIV', 'P', 'SECTION', 'ARTICLE', 'UL', 'OL', 'TABLE', 'H1', 'H2', 'H3'].includes(
              c.tagName
            )
          );
          if (!hasChildBlock) {
            registerCandidate(node);
          }
        }
        node = walker.nextNode();
      }
    }

    if (discovered.length === 0) return;

    const cachedBlocks: TranslatedBlock[] = [];
    const uncachedBlocks: PendingBlock[] = [];

    for (const item of discovered) {
      const cachedTrans = this.cache.get(this.settings.tone, item.text);
      if (cachedTrans) {
        cachedBlocks.push({
          id: item.id,
          tag: item.tag,
          original: item.text,
          translation: cachedTrans
        });
      } else {
        item.el.setAttribute('data-qwen-translating', 'true');
        uncachedBlocks.push(item);
      }
    }

    const totalAdded = cachedBlocks.length + uncachedBlocks.length;
    const nextTotal = this.status.totalBlocks + totalAdded;
    let nextCompleted = this.status.completedBlocks;

    if (cachedBlocks.length > 0) {
      const applyMode = this.pausedToOriginal ? 'original' : this.status.mode;
      applyTranslatedBlocks(cachedBlocks, applyMode);
      nextCompleted += cachedBlocks.length;
    }

    this.emitStatus({
      totalBlocks: nextTotal,
      completedBlocks: nextCompleted,
      running: uncachedBlocks.length > 0 || this.isStreamingBatch
    });

    if (uncachedBlocks.length === 0) return;

    for (const item of uncachedBlocks) {
      this.pendingById.set(item.id, item);

      const rect = item.el.getBoundingClientRect();
      const inInitialViewport =
        rect.bottom >= -250 && rect.top <= (window.innerHeight || 800) + 250;

      if (inInitialViewport) {
        this.visibleQueue.push(item.id);
      } else {
        this.offscreenQueue.push(item.id);
        this.intersectionObserver?.observe(item.el);
      }
    }

    this.scheduleBatchFlush(65);
  }

  private scheduleBatchFlush(delayMs = 65): void {
    if (this.isStreamingBatch || this.status.offline) return;
    if (this.visibleQueue.length === 0 && this.offscreenQueue.length === 0) return;
    if (this.batchScheduleTimer !== null) return;

    this.batchScheduleTimer = window.setTimeout(() => {
      this.batchScheduleTimer = null;
      this.flushNextBatch();
    }, delayMs);
  }

  private popNextBatch(): PendingBlock[] {
    const batch: PendingBlock[] = [];
    let tokenBudget = 0;

    const takeFrom = (queue: string[]) => {
      while (queue.length > 0 && batch.length < MAX_BATCH_BLOCKS) {
        const nextId = queue[0];
        const block = this.pendingById.get(nextId);
        if (!block) {
          queue.shift();
          continue;
        }
        if (batch.length > 0 && tokenBudget + block.estimatedTokens > MAX_BATCH_ESTIMATED_TOKENS) {
          break;
        }
        queue.shift();
        this.intersectionObserver?.unobserve(block.el);
        batch.push(block);
        tokenBudget += block.estimatedTokens;
      }
    };

    // Strict viewport-first priority; fall back to offscreen once visible blocks are empty
    if (this.visibleQueue.length > 0) {
      takeFrom(this.visibleQueue);
    } else {
      takeFrom(this.offscreenQueue);
    }

    return batch;
  }

  private flushNextBatch(): void {
    if (!this.started || this.isStreamingBatch || this.status.offline) return;

    const batch = this.popNextBatch();
    if (batch.length === 0) {
      this.emitStatus({ running: false });
      return;
    }

    this.isStreamingBatch = true;
    this.emitStatus({ running: true });

    const batchById = new Map(batch.map((b) => [b.id, b]));
    const receivedIds = new Set<string>();

    const api = getExtensionApi();
    const port = api.runtime.connect({ name: 'qwen-stream-batch' });
    this.activePort = port;

    const finishBatch = (hadError: boolean) => {
      this.isStreamingBatch = false;
      if (this.activePort === port) {
        this.activePort = null;
      }
      try {
        port.disconnect();
      } catch {
        // Ignore
      }

      for (const item of batch) {
        this.pendingById.delete(item.id);
        if (!receivedIds.has(item.id)) {
          item.el.removeAttribute('data-qwen-translating');
        }
      }

      if (hadError) {
        // Fail silently in the non-intrusive pill without throwing alerts
        this.emitStatus({ running: false, offline: true });
        return;
      }

      const morePending = this.visibleQueue.length > 0 || this.offscreenQueue.length > 0;
      this.emitStatus({ running: morePending });
      if (morePending) {
        this.scheduleBatchFlush(40);
      }
    };

    port.onMessage.addListener(
      (msg: {
        type: string;
        block?: { id: string; translation: string; cached: boolean };
        error?: string;
      }) => {
        if (msg.type === 'BLOCK' && msg.block) {
          const item = batchById.get(msg.block.id);
          if (!item || receivedIds.has(item.id)) return;
          receivedIds.add(item.id);

          this.cache.set(this.settings.tone, item.text, msg.block.translation);
          const applyMode = this.pausedToOriginal ? 'original' : this.status.mode;
          applyTranslatedBlocks(
            [
              {
                id: item.id,
                tag: item.tag,
                original: item.text,
                translation: msg.block.translation
              }
            ],
            applyMode
          );

          this.emitStatus({
            completedBlocks: this.status.completedBlocks + 1
          });
        } else if (msg.type === 'DONE') {
          finishBatch(false);
        } else if (msg.type === 'ERROR') {
          finishBatch(true);
        }
      }
    );

    port.onDisconnect.addListener(() => {
      if (this.isStreamingBatch && this.activePort === port) {
        finishBatch(receivedIds.size === 0);
      }
    });

    port.postMessage({
      type: 'START_BATCH',
      tone: this.settings.tone,
      blocks: batch.map((b) => ({ id: b.id, text: b.text }))
    });
  }
}
