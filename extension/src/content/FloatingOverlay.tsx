import React, { useEffect, useRef, useState } from 'react';
import type { PageRenderMode, ThemeMode, TranslationTone } from '../shared/types';
import type { LiveTranslationStatus } from './livePageTranslator';

export interface SelectionAnchor {
  text: string;
  x: number;
  y: number;
  isTouchDevice: boolean;
}

export interface OverlayState {
  visible: boolean;
  sourceText: string;
  translation: string;
  streaming: boolean;
  phase?: 'draft' | 'polish';
  error: string | null;
  tone: TranslationTone;
  cached?: boolean;
  durationMs?: number;
}

interface FloatingOverlayProps {
  theme: ThemeMode;
  pill: SelectionAnchor | null;
  overlay: OverlayState;
  pageTranslated: boolean;
  pageMode: PageRenderMode;
  liveStatus: LiveTranslationStatus;
  onTranslatePill: () => void;
  onDismissPill: () => void;
  onCloseOverlay: () => void;
  onChangeTone: (tone: TranslationTone) => void;
  onChangePageMode: (mode: PageRenderMode) => void;
  onRestorePage: () => void;
  onToggleLiveOriginal: () => void;
  onRetryLiveOffline: () => void;
  onDismissLivePill: () => void;
}

export const SHADOW_STYLES = `
  :host {
    all: initial;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
  }

  *, *::before, *::after {
    box-sizing: border-box;
  }

  .qwen-root {
    --glass-bg: rgba(255, 255, 255, 0.86);
    --glass-bg-elevated: rgba(248, 250, 252, 0.94);
    --glass-border: rgba(15, 23, 42, 0.14);
    --glass-text: #0f172a;
    --glass-muted: #475569;
    --glass-accent: #0284c7;
    --glass-accent-soft: rgba(2, 132, 199, 0.12);
    --glass-chip-bg: rgba(15, 23, 42, 0.06);
    --glass-shadow: 0 18px 48px -12px rgba(15, 23, 42, 0.28), 0 0 0 1px rgba(255,255,255,0.5) inset;
    --danger-bg: rgba(239, 68, 68, 0.12);
    --danger-text: #b91c1c;
    color: var(--glass-text);
  }

  .qwen-root[data-theme="dark"] {
    --glass-bg: rgba(15, 23, 42, 0.86);
    --glass-bg-elevated: rgba(15, 23, 42, 0.94);
    --glass-border: rgba(248, 250, 252, 0.16);
    --glass-text: #f8fafc;
    --glass-muted: #cbd5e1;
    --glass-accent: #38bdf8;
    --glass-accent-soft: rgba(56, 189, 248, 0.16);
    --glass-chip-bg: rgba(248, 250, 252, 0.1);
    --glass-shadow: 0 20px 54px -10px rgba(0, 0, 0, 0.65), 0 0 0 1px rgba(255,255,255,0.08) inset;
    --danger-bg: rgba(239, 68, 68, 0.18);
    --danger-text: #fca5a5;
  }

  @media (prefers-color-scheme: dark) {
    .qwen-root[data-theme="auto"] {
      --glass-bg: rgba(15, 23, 42, 0.86);
      --glass-bg-elevated: rgba(15, 23, 42, 0.94);
      --glass-border: rgba(248, 250, 252, 0.16);
      --glass-text: #f8fafc;
      --glass-muted: #cbd5e1;
      --glass-accent: #38bdf8;
      --glass-accent-soft: rgba(56, 189, 248, 0.16);
      --glass-chip-bg: rgba(248, 250, 252, 0.1);
      --glass-shadow: 0 20px 54px -10px rgba(0, 0, 0, 0.65), 0 0 0 1px rgba(255,255,255,0.08) inset;
      --danger-bg: rgba(239, 68, 68, 0.18);
      --danger-text: #fca5a5;
    }
  }

  .qwen-pill-wrap {
    position: fixed;
    z-index: 2147483647;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 4px;
    border-radius: 999px;
    background: var(--glass-bg-elevated);
    backdrop-filter: blur(18px) saturate(160%);
    -webkit-backdrop-filter: blur(18px) saturate(160%);
    border: 1px solid var(--glass-border);
    box-shadow: var(--glass-shadow);
    animation: qwen-pop 140ms ease-out;
  }

  .qwen-pill-btn {
    appearance: none;
    border: none;
    background: linear-gradient(135deg, #2563eb, #0284c7);
    color: #ffffff;
    font-size: 13px;
    font-weight: 600;
    min-height: 36px;
    padding: 0 14px;
    border-radius: 999px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    touch-action: manipulation;
    white-space: nowrap;
  }

  .qwen-pill-btn:active {
    transform: scale(0.97);
  }

  .qwen-pill-close {
    appearance: none;
    border: none;
    background: var(--glass-chip-bg);
    color: var(--glass-muted);
    width: 34px;
    height: 34px;
    border-radius: 999px;
    cursor: pointer;
    font-size: 16px;
    line-height: 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    touch-action: manipulation;
  }

  .qwen-card {
    position: fixed;
    z-index: 2147483647;
    right: 16px;
    bottom: 16px;
    width: min(440px, calc(100vw - 24px));
    max-height: min(72vh, 560px);
    display: flex;
    flex-direction: column;
    border-radius: 18px;
    background: var(--glass-bg);
    backdrop-filter: blur(22px) saturate(170%);
    -webkit-backdrop-filter: blur(22px) saturate(170%);
    border: 1px solid var(--glass-border);
    box-shadow: var(--glass-shadow);
    overflow: hidden;
    animation: qwen-pop 160ms ease-out;
  }

  @media (max-width: 540px) {
    .qwen-card {
      left: 10px;
      right: 10px;
      bottom: max(10px, env(safe-area-inset-bottom));
      width: auto;
      max-height: 68vh;
      border-radius: 20px;
    }
    .qwen-pill-btn {
      min-height: 42px;
      padding: 0 18px;
      font-size: 14px;
    }
    .qwen-pill-close {
      width: 40px;
      height: 40px;
    }
  }

  .qwen-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 12px 14px;
    border-bottom: 1px solid var(--glass-border);
  }

  .qwen-brand {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 13px;
    font-weight: 700;
    letter-spacing: -0.01em;
  }

  .qwen-badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    border-radius: 8px;
    background: linear-gradient(135deg, #2563eb, #0ea5e9);
    color: #fff;
    font-size: 12px;
    font-weight: 700;
  }

  .qwen-actions {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .qwen-icon-btn {
    appearance: none;
    border: 1px solid var(--glass-border);
    background: var(--glass-chip-bg);
    color: var(--glass-text);
    min-height: 36px;
    min-width: 36px;
    padding: 0 10px;
    border-radius: 10px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    touch-action: manipulation;
  }

  .qwen-style-bar {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 8px 14px;
    border-bottom: 1px solid var(--glass-border);
    overflow-x: auto;
  }

  .qwen-style-chip {
    appearance: none;
    border: 1px solid transparent;
    background: var(--glass-chip-bg);
    color: var(--glass-muted);
    min-height: 32px;
    padding: 0 12px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    touch-action: manipulation;
  }

  .qwen-style-chip[data-active="true"] {
    background: var(--glass-accent-soft);
    color: var(--glass-accent);
    border-color: var(--glass-accent);
  }

  .qwen-body {
    padding: 14px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .qwen-source-toggle {
    appearance: none;
    border: 1px solid var(--glass-border);
    background: var(--glass-chip-bg);
    color: var(--glass-muted);
    text-align: left;
    padding: 8px 10px;
    border-radius: 10px;
    font-size: 12px;
    line-height: 1.45;
    cursor: pointer;
    touch-action: manipulation;
  }

  .qwen-translation {
    font-size: 14.5px;
    line-height: 1.65;
    white-space: pre-wrap;
    word-break: break-word;
    color: var(--glass-text);
  }

  .qwen-cursor {
    display: inline-block;
    width: 7px;
    height: 14px;
    margin-left: 3px;
    vertical-align: -2px;
    background: var(--glass-accent);
    border-radius: 2px;
    animation: qwen-blink 0.9s infinite;
  }

  .qwen-error {
    padding: 10px 12px;
    border-radius: 10px;
    background: var(--danger-bg);
    color: var(--danger-text);
    font-size: 12.5px;
    line-height: 1.45;
  }

  .qwen-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 8px 14px;
    border-top: 1px solid var(--glass-border);
    font-size: 11px;
    color: var(--glass-muted);
  }

  .qwen-page-bar {
    position: fixed;
    z-index: 2147483646;
    left: 50%;
    transform: translateX(-50%);
    bottom: max(14px, env(safe-area-inset-bottom));
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 5px;
    border-radius: 999px;
    background: var(--glass-bg-elevated);
    backdrop-filter: blur(20px) saturate(165%);
    -webkit-backdrop-filter: blur(20px) saturate(165%);
    border: 1px solid var(--glass-border);
    box-shadow: var(--glass-shadow);
    max-width: calc(100vw - 16px);
  }

  .qwen-page-tab {
    appearance: none;
    border: none;
    background: transparent;
    color: var(--glass-muted);
    min-height: 36px;
    padding: 0 12px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    touch-action: manipulation;
    white-space: nowrap;
  }

  .qwen-page-tab[data-active="true"] {
    background: linear-gradient(135deg, #2563eb, #0284c7);
    color: #fff;
  }

  .qwen-status-pill {
    position: fixed;
    z-index: 2147483645;
    right: 14px;
    bottom: max(14px, env(safe-area-inset-bottom));
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 5px 8px 5px 12px;
    border-radius: 999px;
    background: var(--glass-bg-elevated);
    backdrop-filter: blur(20px) saturate(165%);
    -webkit-backdrop-filter: blur(20px) saturate(165%);
    border: 1px solid var(--glass-border);
    box-shadow: var(--glass-shadow);
    max-width: calc(100vw - 20px);
    font-size: 12px;
    font-weight: 600;
    animation: qwen-pop 160ms ease-out;
  }

  @media (max-width: 540px) {
    .qwen-status-pill {
      right: auto;
      left: 50%;
      transform: translateX(-50%);
    }
  }

  .qwen-status-dot {
    width: 8px;
    height: 8px;
    border-radius: 999px;
    background: #10b981;
    flex-shrink: 0;
  }

  .qwen-status-dot[data-state="running"] {
    background: #0ea5e9;
    animation: qwen-blink 1s infinite;
  }

  .qwen-status-dot[data-state="offline"] {
    background: #f59e0b;
  }

  .qwen-status-label {
    color: var(--glass-text);
    white-space: nowrap;
  }

  .qwen-status-toggle {
    appearance: none;
    border: 1px solid var(--glass-border);
    background: var(--glass-chip-bg);
    color: var(--glass-text);
    min-height: 30px;
    padding: 0 10px;
    border-radius: 999px;
    font-size: 11.5px;
    font-weight: 600;
    cursor: pointer;
    touch-action: manipulation;
    white-space: nowrap;
  }

  .qwen-status-close {
    appearance: none;
    border: none;
    background: transparent;
    color: var(--glass-muted);
    width: 28px;
    height: 28px;
    border-radius: 999px;
    font-size: 15px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    touch-action: manipulation;
  }

  @keyframes qwen-pop {
    from { opacity: 0; transform: translateY(6px) scale(0.98); }
    to { opacity: 1; transform: translateY(0) scale(1); }
  }

  @keyframes qwen-blink {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.2; }
  }
`;

export const FloatingOverlay: React.FC<FloatingOverlayProps> = ({
  theme,
  pill,
  overlay,
  pageTranslated,
  pageMode,
  liveStatus,
  onTranslatePill,
  onDismissPill,
  onCloseOverlay,
  onChangeTone,
  onChangePageMode,
  onRestorePage,
  onToggleLiveOriginal,
  onRetryLiveOffline,
  onDismissLivePill
}) => {
  const [copied, setCopied] = useState(false);
  const [showFullSource, setShowFullSource] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setCopied(false);
  }, [overlay.sourceText]);

  useEffect(() => {
    if (overlay.streaming && bodyRef.current) {
      bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
    }
  }, [overlay.translation, overlay.streaming]);

  const handleCopy = async () => {
    if (!overlay.translation) return;
    try {
      await navigator.clipboard.writeText(overlay.translation);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard may be blocked in insecure contexts
    }
  };

  // Compute safe viewport coordinates for the floating selection pill
  const renderPillStyle = (): React.CSSProperties => {
    if (!pill) return {};
    if (pill.isTouchDevice || window.innerWidth < 520) {
      return {
        left: '50%',
        transform: 'translateX(-50%)',
        bottom: 'max(16px, env(safe-area-inset-bottom))'
      };
    }
    const clampedLeft = Math.max(12, Math.min(window.innerWidth - 170, pill.x));
    const clampedTop = Math.max(12, Math.min(window.innerHeight - 64, pill.y));
    return {
      left: `${clampedLeft}px`,
      top: `${clampedTop}px`
    };
  };

  return (
    <div className="qwen-root" data-theme={theme}>
      {pill && !overlay.visible && (
        <div
          className="qwen-pill-wrap"
          style={renderPillStyle()}
          onMouseDown={(e) => e.preventDefault()}
        >
          <button
            type="button"
            className="qwen-pill-btn"
            onClick={onTranslatePill}
            aria-label="Translate selected Chinese text"
          >
            <span>译</span>
            <span>Translate</span>
          </button>
          <button
            type="button"
            className="qwen-pill-close"
            onClick={onDismissPill}
            aria-label="Dismiss translate button"
          >
            ×
          </button>
        </div>
      )}

      {overlay.visible && (
        <div className="qwen-card" role="dialog" aria-label="Qwen Chinese-to-English Translation">
          <div className="qwen-header">
            <div className="qwen-brand">
              <span className="qwen-badge">译</span>
              <span>Qwen Translator</span>
            </div>
            <div className="qwen-actions">
              <button
                type="button"
                className="qwen-icon-btn"
                onClick={handleCopy}
                disabled={!overlay.translation}
              >
                {copied ? 'Copied' : 'Copy'}
              </button>
              <button
                type="button"
                className="qwen-icon-btn"
                onClick={onCloseOverlay}
                aria-label="Close translation overlay"
              >
                ✕
              </button>
            </div>
          </div>

          <div className="qwen-style-bar">
            {(
              [
                { id: 'natural', label: 'Natural' },
                { id: 'formal', label: 'Formal' },
                { id: 'technical', label: 'Technical' },
                { id: 'faithful', label: 'Faithful' }
              ] as Array<{ id: TranslationTone; label: string }>
            ).map((toneOption) => (
              <button
                key={toneOption.id}
                type="button"
                className="qwen-style-chip"
                data-active={overlay.tone === toneOption.id}
                onClick={() => onChangeTone(toneOption.id)}
              >
                {toneOption.label}
              </button>
            ))}
          </div>

          <div className="qwen-body" ref={bodyRef}>
            <button
              type="button"
              className="qwen-source-toggle"
              onClick={() => setShowFullSource((v) => !v)}
            >
              <strong>原文: </strong>
              {showFullSource || overlay.sourceText.length <= 90
                ? overlay.sourceText
                : `${overlay.sourceText.slice(0, 90)}… (tap to expand)`}
            </button>

            {overlay.error ? (
              <div className="qwen-error">
                <strong>Connection Error:</strong> {overlay.error}
              </div>
            ) : (
              <div className="qwen-translation">
                {overlay.translation || (overlay.streaming ? 'Translating locally with Qwen2.5-7B…' : '')}
                {overlay.streaming && <span className="qwen-cursor" />}
              </div>
            )}
          </div>

          <div className="qwen-meta">
            <span>
              {overlay.streaming
                ? overlay.phase === 'polish'
                  ? 'Polishing English cadence…'
                  : 'Rewriting locally with Qwen2.5-7B…'
                : 'Ready'}
            </span>
            <span>
              {overlay.cached
                ? 'Cached'
                : overlay.durationMs
                  ? `${(overlay.durationMs / 1000).toFixed(1)}s`
                  : 'Qwen2.5-7B'}
            </span>
          </div>
        </div>
      )}

      {liveStatus.active && !liveStatus.dismissed && !overlay.visible && !pageTranslated && (
        <div className="qwen-status-pill" role="status" aria-live="polite">
          <span
            className="qwen-status-dot"
            data-state={
              liveStatus.offline ? 'offline' : liveStatus.running ? 'running' : 'done'
            }
          />
          <span className="qwen-status-label">
            {liveStatus.offline
              ? 'Backend offline'
              : liveStatus.running
                ? `Rewriting page… ${liveStatus.completedBlocks}/${liveStatus.totalBlocks}`
                : liveStatus.mode === 'original'
                  ? 'Original Chinese'
                  : `Translated ${liveStatus.completedBlocks}/${liveStatus.totalBlocks}`}
          </span>
          {liveStatus.offline ? (
            <button
              type="button"
              className="qwen-status-toggle"
              onClick={onRetryLiveOffline}
            >
              Retry
            </button>
          ) : (
            <button
              type="button"
              className="qwen-status-toggle"
              onClick={onToggleLiveOriginal}
            >
              {liveStatus.mode === 'original' ? 'Show English' : 'Show Original'}
            </button>
          )}
          <button
            type="button"
            className="qwen-status-close"
            onClick={onDismissLivePill}
            aria-label="Dismiss status pill"
          >
            ×
          </button>
        </div>
      )}

      {pageTranslated && !overlay.visible && (
        <div className="qwen-page-bar" role="toolbar" aria-label="Page translation view mode">
          <button
            type="button"
            className="qwen-page-tab"
            data-active={pageMode === 'english'}
            onClick={() => onChangePageMode('english')}
          >
            English
          </button>
          <button
            type="button"
            className="qwen-page-tab"
            data-active={pageMode === 'bilingual'}
            onClick={() => onChangePageMode('bilingual')}
          >
            Bilingual
          </button>
          <button
            type="button"
            className="qwen-page-tab"
            data-active={pageMode === 'original'}
            onClick={() => onChangePageMode('original')}
          >
            中文 Original
          </button>
          <button
            type="button"
            className="qwen-page-tab"
            onClick={onRestorePage}
            aria-label="Restore page and hide bar"
          >
            ✕
          </button>
        </div>
      )}
    </div>
  );
};
