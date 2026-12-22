import React, { useEffect, useRef, useState } from 'react';
import {
  Ban,
  CheckCircle,
  Columns2,
  Globe,
  Layers,
  RefreshCw,
  RotateCcw,
  StopCircle,
  Zap
} from 'lucide-react';
import {
  cancelDocumentJob,
  getDocumentStatus,
  startDocumentTranslation
} from '../../shared/api';
import { getActiveTab, getExtensionApi, sendMessageToTab } from '../../shared/browser';
import { getEffectiveSiteRule } from '../../shared/storage';
import type {
  ExtensionMessage,
  ExtensionSettings,
  ExtractedPagePayload,
  PageRenderMode,
  SiteRule,
  TranslationJob
} from '../../shared/types';

interface PagePanelProps {
  settings: ExtensionSettings;
  onJobActivated: (jobId: string) => void;
  onUpdateSettings: (patch: Partial<ExtensionSettings>) => Promise<void>;
}

export const PagePanel: React.FC<PagePanelProps> = ({
  settings,
  onJobActivated,
  onUpdateSettings
}) => {
  const [pageInfo, setPageInfo] = useState<ExtractedPagePayload | null>(null);
  const [job, setJob] = useState<TranslationJob | null>(null);
  const [renderMode, setRenderMode] = useState<PageRenderMode>(
    settings.pageDisplayMode === 'bilingual' ? 'bilingual' : 'english'
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeTabId, setActiveTabId] = useState<number | null>(null);
  const [currentHost, setCurrentHost] = useState<string>('');
  const pollTimerRef = useRef<number | null>(null);

  useEffect(() => {
    void getActiveTab()
      .then((tab) => {
        if (tab?.id !== undefined) setActiveTabId(tab.id);
        if (tab?.url) {
          try {
            const parsed = new URL(tab.url);
            if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
              setCurrentHost(parsed.hostname.toLowerCase());
            }
          } catch {
            // Ignore non-http URLs
          }
        }
      })
      .catch(() => undefined);
  }, []);

  const stopPolling = () => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  useEffect(() => {
    return () => stopPolling();
  }, []);

  const ensureTabContentReady = async (tabId: number): Promise<ExtractedPagePayload> => {
    try {
      return await sendMessageToTab<ExtractedPagePayload>(tabId, {
        type: 'EXTRACT_PAGE'
      } satisfies ExtensionMessage);
    } catch {
      // Tab may have been open prior to extension install/reload — inject content.js dynamically
      const api = getExtensionApi();
      if (api.scripting?.executeScript) {
        await api.scripting.executeScript({
          target: { tabId },
          files: ['content.js']
        });
        return await sendMessageToTab<ExtractedPagePayload>(tabId, {
          type: 'EXTRACT_PAGE'
        } satisfies ExtensionMessage);
      }
      throw new Error('Cannot access this page. Reload the tab or open a standard webpage.');
    }
  };

  const applyToTab = async (tabId: number, currentJob: TranslationJob, mode: PageRenderMode) => {
    if (currentJob.translatedBlocks.length === 0) return;
    await sendMessageToTab(tabId, {
      type: 'APPLY_PAGE_TRANSLATION',
      blocks: currentJob.translatedBlocks,
      mode
    } satisfies ExtensionMessage).catch(() => undefined);
  };

  const pollJob = (jobId: string, tabId: number, targetMode: PageRenderMode) => {
    stopPolling();
    const tick = async () => {
      try {
        const latest = await getDocumentStatus(settings, jobId);
        setJob(latest);

        if (
          settings.pageDisplayMode !== 'side-panel' &&
          latest.translatedBlocks.length > 0
        ) {
          await applyToTab(tabId, latest, targetMode);
        }

        if (latest.status === 'queued' || latest.status === 'running') {
          pollTimerRef.current = window.setTimeout(() => void tick(), 950);
        } else {
          setLoading(false);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to poll job status');
        setLoading(false);
      }
    };
    void tick();
  };

  const handleTranslatePage = async () => {
    setError(null);
    setLoading(true);
    stopPolling();

    try {
      const tab = await getActiveTab();
      if (!tab?.id) {
        throw new Error('No active browser tab found.');
      }
      if (tab.url && /^(chrome|edge|about|moz-extension):/i.test(tab.url)) {
        throw new Error('Browser internal pages cannot be modified by extensions.');
      }

      setActiveTabId(tab.id);
      const extracted = await ensureTabContentReady(tab.id);
      setPageInfo(extracted);

      if (extracted.blocks.length === 0) {
        throw new Error('No readable Chinese text blocks were detected on this page.');
      }

      const targetMode: PageRenderMode =
        settings.pageDisplayMode === 'bilingual' ? 'bilingual' : 'english';
      setRenderMode(targetMode);

      const started = await startDocumentTranslation(settings, {
        title: extracted.title,
        url: extracted.url,
        blocks: extracted.blocks
      });

      onJobActivated(started.jobId);
      pollJob(started.jobId, tab.id, targetMode);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start page translation');
      setLoading(false);
    }
  };

  const handleSwitchInPlaceMode = async (mode: PageRenderMode) => {
    setRenderMode(mode);
    if (activeTabId !== null) {
      await sendMessageToTab(activeTabId, {
        type: 'SET_PAGE_MODE',
        mode
      } satisfies ExtensionMessage).catch(() => undefined);
    }
  };

  const handleRestoreOriginal = async () => {
    if (activeTabId !== null) {
      await sendMessageToTab(activeTabId, {
        type: 'RESTORE_PAGE'
      } satisfies ExtensionMessage).catch(() => undefined);
      setRenderMode('original');
    }
  };

  const handleCancel = async () => {
    if (!job) return;
    stopPolling();
    try {
      const cancelled = await cancelDocumentJob(settings, job.jobId);
      setJob(cancelled);
    } catch {
      // Ignore
    } finally {
      setLoading(false);
    }
  };

  const siteRule = currentHost ? getEffectiveSiteRule(settings, currentHost) : null;

  const handleSetSiteRule = async (nextRule: SiteRule | null) => {
    if (!currentHost) return;
    const nextRules = { ...settings.siteRules };
    if (nextRule === null) {
      delete nextRules[currentHost];
    } else {
      nextRules[currentHost] = nextRule;
    }
    await onUpdateSettings({ siteRules: nextRules });
    if (nextRule === 'always' && activeTabId !== null) {
      await sendMessageToTab(activeTabId, {
        type: 'TRIGGER_AUTO_TRANSLATE'
      } satisfies ExtensionMessage).catch(() => undefined);
    }
  };

  const handleFastAutoTranslateNow = async () => {
    if (activeTabId === null) return;
    await sendMessageToTab(activeTabId, {
      type: 'TRIGGER_AUTO_TRANSLATE'
    } satisfies ExtensionMessage).catch(() => undefined);
  };

  const isRunning = job?.status === 'queued' || job?.status === 'running';

  return (
    <div className="flex flex-col gap-3">
      <div className="glass-card rounded-2xl p-3 flex flex-col gap-2.5">
        <label className="flex items-center justify-between gap-3 text-xs cursor-pointer">
          <div className="flex flex-col">
            <span className="font-bold">Auto-translate Chinese pages</span>
            <span className="text-[11px] text-muted">
              Streams visible viewport paragraphs first via Gemini Free Tier
            </span>
          </div>
          <input
            type="checkbox"
            checked={settings.autoTranslatePages}
            onChange={(e) => void onUpdateSettings({ autoTranslatePages: e.target.checked })}
            className="w-5 h-5 accent-sky-500 shrink-0"
          />
        </label>

        {currentHost && (
          <div className="pt-2 border-t border-slate-500/15 flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] text-muted font-mono truncate max-w-[170px]" title={currentHost}>
              {currentHost}
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => void handleSetSiteRule(siteRule === 'always' ? null : 'always')}
                className={`min-h-[30px] px-2.5 rounded-lg text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer ${
                  siteRule === 'always'
                    ? 'bg-emerald-600 text-white'
                    : 'glass-btn-secondary text-muted'
                }`}
              >
                <CheckCircle className="w-3 h-3" />
                Always translate this site
              </button>
              <button
                type="button"
                onClick={() => void handleSetSiteRule(siteRule === 'never' ? null : 'never')}
                className={`min-h-[30px] px-2.5 rounded-lg text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer ${
                  siteRule === 'never'
                    ? 'bg-rose-600 text-white'
                    : 'glass-btn-secondary text-muted'
                }`}
              >
                <Ban className="w-3 h-3" />
                Never translate this site
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="glass-card rounded-2xl p-3.5 flex flex-col gap-3">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h2 className="text-sm font-bold flex items-center gap-1.5">
              <Globe className="w-4 h-4 text-sky-500" />
              Active Webpage Translator
            </h2>
            <p className="text-xs text-muted mt-0.5">
              Fast viewport-first rewrite or full document job with glossary continuity.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void handleFastAutoTranslateNow()}
            className="glass-btn-primary flex-1 min-h-[42px] px-3.5 rounded-xl text-xs sm:text-sm font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <Zap className="w-4 h-4" />
            Fast Live Translate
          </button>

          <button
            type="button"
            onClick={handleTranslatePage}
            disabled={loading && isRunning}
            className="glass-btn-secondary flex-1 min-h-[42px] px-3.5 rounded-xl text-xs sm:text-sm font-semibold inline-flex items-center justify-center gap-1.5 disabled:opacity-50 cursor-pointer"
          >
            {isRunning ? (
              <>
                <RefreshCw className="w-4 h-4 animate-spin" />
                Full Job ({job?.progress ?? 0}%)
              </>
            ) : (
              <>
                <Layers className="w-4 h-4" />
                Full Page + Glossary
              </>
            )}
          </button>

          {isRunning && (
            <button
              type="button"
              onClick={handleCancel}
              className="min-h-[42px] px-3.5 rounded-xl text-xs font-semibold bg-rose-600 text-white inline-flex items-center gap-1.5 cursor-pointer"
            >
              <StopCircle className="w-4 h-4" />
              Stop
            </button>
          )}
        </div>

        {error && (
          <div className="rounded-xl p-2.5 text-xs bg-rose-500/15 text-rose-500 border border-rose-500/30">
            {error}
          </div>
        )}

        {job && (
          <div className="flex flex-col gap-2 pt-1 border-t border-white/10">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium truncate max-w-[65%]" title={pageInfo?.title || job.title}>
                {pageInfo?.title || job.title}
              </span>
              <span className="text-muted">
                {job.completedChunks}/{job.totalChunks} chunks · {Object.keys(job.glossary).length} terms
              </span>
            </div>

            <div className="w-full h-2 rounded-full bg-slate-500/20 overflow-hidden">
              <div
                className="h-full bg-gradient-to-r from-blue-600 to-sky-400 transition-all duration-300"
                style={{ width: `${job.progress}%` }}
              />
            </div>

            {job.translatedBlocks.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 pt-1">
                <button
                  type="button"
                  onClick={() => void handleSwitchInPlaceMode('english')}
                  className={`min-h-[36px] px-3 rounded-lg text-xs font-semibold cursor-pointer ${
                    renderMode === 'english' ? 'glass-btn-primary' : 'glass-btn-secondary'
                  }`}
                >
                  In-Place English
                </button>
                <button
                  type="button"
                  onClick={() => void handleSwitchInPlaceMode('bilingual')}
                  className={`min-h-[36px] px-3 rounded-lg text-xs font-semibold cursor-pointer ${
                    renderMode === 'bilingual' ? 'glass-btn-primary' : 'glass-btn-secondary'
                  }`}
                >
                  Bilingual
                </button>
                <button
                  type="button"
                  onClick={() => void handleRestoreOriginal()}
                  className={`min-h-[36px] px-3 rounded-lg text-xs font-semibold inline-flex items-center gap-1 cursor-pointer ${
                    renderMode === 'original' ? 'glass-btn-primary' : 'glass-btn-secondary'
                  }`}
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  中文 Original
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {job && job.translatedBlocks.length > 0 && (
        <div className="glass-card rounded-2xl p-3 flex flex-col gap-2.5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold uppercase tracking-wider text-muted inline-flex items-center gap-1.5">
              <Columns2 className="w-3.5 h-3.5" />
              Side-by-Side Preview ({job.translatedBlocks.length} blocks)
            </span>
          </div>
          <div className="flex flex-col gap-2 max-h-[340px] overflow-y-auto pr-1">
            {job.translatedBlocks.map((b) => (
              <div
                key={b.id}
                className="glass-input rounded-xl p-2.5 grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs leading-relaxed"
              >
                <div className="text-muted border-b sm:border-b-0 sm:border-r border-slate-500/20 pb-2 sm:pb-0 sm:pr-2">
                  {b.original}
                </div>
                <div className="font-medium">{b.translation}</div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
