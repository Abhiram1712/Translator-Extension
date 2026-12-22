import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { getExtensionApi } from '../shared/browser';
import { loadSettings } from '../shared/storage';
import type {
  ExtensionMessage,
  PageRenderMode,
  ThemeMode,
  TranslationTone
} from '../shared/types';
import { extractReadableDomBlocks } from './domExtractor';
import {
  applyTranslatedBlocks,
  getCurrentPageRenderMode,
  hasAppliedTranslations,
  restoreOriginalPage,
  setPageRenderMode
} from './inPlaceRenderer';
import {
  FloatingOverlay,
  SHADOW_STYLES,
  type OverlayState,
  type SelectionAnchor
} from './FloatingOverlay';
import { LivePageTranslator, type LiveTranslationStatus } from './livePageTranslator';

const CJK_REGEX = /[\u3400-\u4DBF\u4E00-\u9FFF]/;

const ContentApp: React.FC = () => {
  const [theme, setTheme] = useState<ThemeMode>('auto');
  const [showFloatingPill, setShowFloatingPill] = useState(true);
  const [polishPass, setPolishPass] = useState(false);
  const [pill, setPill] = useState<SelectionAnchor | null>(null);
  const [pageTranslated, setPageTranslated] = useState(false);
  const [pageMode, setPageMode] = useState<PageRenderMode>('original');
  const [liveStatus, setLiveStatus] = useState<LiveTranslationStatus>({
    active: false,
    running: false,
    offline: false,
    completedBlocks: 0,
    totalBlocks: 0,
    mode: 'english',
    dismissed: false
  });
  const [overlay, setOverlay] = useState<OverlayState>({
    visible: false,
    sourceText: '',
    translation: '',
    streaming: false,
    phase: 'draft',
    error: null,
    tone: 'natural'
  });

  const activePortRef = useRef<chrome.runtime.Port | null>(null);
  const liveTranslatorRef = useRef<LivePageTranslator | null>(null);
  const settingsLoadedRef = useRef(false);

  const syncSettings = useCallback(async () => {
    const s = await loadSettings();
    setTheme(s.theme);
    setShowFloatingPill(s.showFloatingPill);
    setPolishPass(s.polishPass);
    if (!settingsLoadedRef.current) {
      settingsLoadedRef.current = true;
      setOverlay((prev) => ({ ...prev, tone: s.tone }));

      const translator = new LivePageTranslator(s, (nextStatus) => {
        setLiveStatus(nextStatus);
      });
      liveTranslatorRef.current = translator;
      void translator.startIfEligible(false);
    }
  }, []);

  useEffect(() => {
    void syncSettings();
    return () => {
      liveTranslatorRef.current?.stopAndRestore();
    };
  }, [syncSettings]);

  const startStreamingTranslation = useCallback(
    (text: string, toneOverride?: TranslationTone) => {
      activePortRef.current?.disconnect();

      const api = getExtensionApi();
      const port = api.runtime.connect({ name: 'qwen-stream-text' });
      activePortRef.current = port;

      setPill(null);
      setOverlay((prev) => ({
        visible: true,
        sourceText: text,
        translation: '',
        streaming: true,
        phase: 'draft',
        error: null,
        tone: toneOverride ?? prev.tone,
        cached: undefined,
        durationMs: undefined
      }));

      port.onMessage.addListener(
        (msg: {
          type: string;
          text?: string;
          phase?: 'draft' | 'polish';
          error?: string;
          payload?: { translation: string; cached: boolean; durationMs: number };
        }) => {
          if (msg.type === 'PHASE') {
            setOverlay((prev) => ({
              ...prev,
              phase: msg.phase ?? 'draft'
            }));
          } else if (msg.type === 'CHUNK') {
            setOverlay((prev) => ({
              ...prev,
              phase: msg.phase ?? prev.phase,
              translation: msg.text ?? prev.translation
            }));
          } else if (msg.type === 'DONE') {
            setOverlay((prev) => ({
              ...prev,
              translation: msg.payload?.translation ?? prev.translation,
              streaming: false,
              cached: msg.payload?.cached,
              durationMs: msg.payload?.durationMs
            }));
            port.disconnect();
          } else if (msg.type === 'ERROR') {
            setOverlay((prev) => ({
              ...prev,
              streaming: false,
              error: msg.error ?? 'Translation failed'
            }));
            port.disconnect();
          }
        }
      );

      port.postMessage({
        type: 'START',
        text,
        tone: toneOverride ?? overlay.tone,
        polishPass
      });
    },
    [overlay.tone, polishPass]
  );

  // Selection detector supporting desktop mouseup AND mobile touch/selectionchange
  useEffect(() => {
    let debounceTimer: number | undefined;
    let lastTouch = false;

    const evaluateSelection = (isTouch: boolean) => {
      if (!showFloatingPill) {
        setPill(null);
        return;
      }
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) {
        setPill(null);
        return;
      }

      const anchorEl =
        sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode?.parentElement;
      if (anchorEl?.closest('#qwen-translator-root')) {
        return;
      }

      const selectedText = sel.toString().trim();
      if (!selectedText || selectedText.length > 5000 || !CJK_REGEX.test(selectedText)) {
        setPill(null);
        return;
      }

      try {
        const range = sel.getRangeAt(0);
        const rect = range.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) return;

        setPill({
          text: selectedText,
          x: rect.left,
          y: rect.bottom + 8,
          isTouchDevice: isTouch || navigator.maxTouchPoints > 0
        });
      } catch {
        setPill(null);
      }
    };

    const onMouseUp = () => {
      lastTouch = false;
      window.setTimeout(() => evaluateSelection(false), 30);
    };

    const onTouchEnd = () => {
      lastTouch = true;
      window.setTimeout(() => evaluateSelection(true), 120);
    };

    const onSelectionChange = () => {
      window.clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(() => {
        evaluateSelection(lastTouch);
      }, 280);
    };

    document.addEventListener('mouseup', onMouseUp, true);
    document.addEventListener('touchend', onTouchEnd, true);
    document.addEventListener('selectionchange', onSelectionChange, true);

    return () => {
      window.clearTimeout(debounceTimer);
      document.removeEventListener('mouseup', onMouseUp, true);
      document.removeEventListener('touchend', onTouchEnd, true);
      document.removeEventListener('selectionchange', onSelectionChange, true);
    };
  }, [showFloatingPill]);

  // Listen for popup / sidepanel / background commands
  useEffect(() => {
    const api = getExtensionApi();
    const listener = (
      message: ExtensionMessage,
      _sender: chrome.runtime.MessageSender,
      sendResponse: (resp: unknown) => void
    ) => {
      if (message.type === 'EXTRACT_PAGE') {
        const extracted = extractReadableDomBlocks();
        sendResponse(extracted);
        return false;
      }

      if (message.type === 'APPLY_PAGE_TRANSLATION') {
        const nextMode = applyTranslatedBlocks(message.blocks, message.mode);
        setPageTranslated(hasAppliedTranslations());
        setPageMode(nextMode);
        sendResponse({ ok: true, mode: nextMode });
        return false;
      }

      if (message.type === 'SET_PAGE_MODE') {
        const nextMode = setPageRenderMode(message.mode);
        setPageMode(nextMode);
        sendResponse({ ok: true, mode: nextMode });
        return false;
      }

      if (message.type === 'RESTORE_PAGE') {
        restoreOriginalPage();
        setPageMode('original');
        setPageTranslated(false);
        sendResponse({ ok: true });
        return false;
      }

      if (message.type === 'TRIGGER_AUTO_TRANSLATE') {
        void liveTranslatorRef.current?.startIfEligible(true);
        sendResponse({ ok: true });
        return false;
      }

      if (message.type === 'OPEN_OVERLAY_WITH_TEXT') {
        startStreamingTranslation(message.text);
        sendResponse({ ok: true });
        return false;
      }

      if (message.type === 'SETTINGS_UPDATED') {
        setTheme(message.settings.theme);
        setShowFloatingPill(message.settings.showFloatingPill);
        setPolishPass(message.settings.polishPass);
        setOverlay((prev) => ({ ...prev, tone: message.settings.tone }));
        void liveTranslatorRef.current?.handleSettingsUpdate(message.settings);
        sendResponse({ ok: true });
        return false;
      }

      return false;
    };

    api.runtime.onMessage.addListener(listener);
    return () => {
      api.runtime.onMessage.removeListener(listener);
    };
  }, [startStreamingTranslation]);

  useEffect(() => {
    setPageTranslated(hasAppliedTranslations());
    setPageMode(getCurrentPageRenderMode());
  }, []);

  return (
    <FloatingOverlay
      theme={theme}
      pill={pill}
      overlay={overlay}
      pageTranslated={pageTranslated}
      pageMode={pageMode}
      liveStatus={liveStatus}
      onTranslatePill={() => {
        if (pill?.text) {
          startStreamingTranslation(pill.text);
        }
      }}
      onDismissPill={() => setPill(null)}
      onCloseOverlay={() => {
        activePortRef.current?.disconnect();
        setOverlay((prev) => ({ ...prev, visible: false, streaming: false }));
      }}
      onChangeTone={(newTone) => {
        setOverlay((prev) => ({ ...prev, tone: newTone }));
        if (overlay.sourceText) {
          startStreamingTranslation(overlay.sourceText, newTone);
        }
      }}
      onChangePageMode={(mode) => {
        const next = setPageRenderMode(mode);
        setPageMode(next);
      }}
      onRestorePage={() => {
        restoreOriginalPage();
        setPageMode('original');
        setPageTranslated(false);
      }}
      onToggleLiveOriginal={() => liveTranslatorRef.current?.toggleOriginalMode()}
      onRetryLiveOffline={() => liveTranslatorRef.current?.retryOffline()}
      onDismissLivePill={() => liveTranslatorRef.current?.dismissPill()}
    />
  );
};

function mountContentRoot() {
  if (document.getElementById('qwen-translator-root')) return;
  const host = document.createElement('div');
  host.id = 'qwen-translator-root';
  host.setAttribute('data-qwen-ui', 'true');
  document.documentElement.appendChild(host);

  const shadow = host.attachShadow({ mode: 'open' });
  const styleEl = document.createElement('style');
  styleEl.textContent = SHADOW_STYLES;
  shadow.appendChild(styleEl);

  const mountPoint = document.createElement('div');
  shadow.appendChild(mountPoint);

  createRoot(mountPoint).render(<ContentApp />);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', mountContentRoot, { once: true });
} else {
  mountContentRoot();
}
