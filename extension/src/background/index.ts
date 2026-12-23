import { getExtensionApi, hasSidePanelSupport, openSidePanelOrTab } from '../shared/browser';
import { checkServerHealth, streamTranslateBatch, streamTranslateText } from '../shared/api';
import { loadSettings } from '../shared/storage';
import type { ExtensionMessage, TranslationTone } from '../shared/types';

const api = getExtensionApi();
const CONTEXT_MENU_ID = 'qwen-translate-selection';

function setupContextMenu() {
  if (!api.contextMenus) return;
  try {
    api.contextMenus.removeAll(() => {
      void api.runtime.lastError;
      api.contextMenus.create(
        {
          id: CONTEXT_MENU_ID,
          title: 'Translate Chinese Selection (Qwen)',
          contexts: ['selection']
        },
        () => {
          void api.runtime.lastError;
        }
      );
    });
  } catch {
    // Some mobile browsers do not expose contextMenus
  }
}

api.runtime.onInstalled.addListener(() => {
  setupContextMenu();
  if (hasSidePanelSupport()) {
    try {
      void api.sidePanel.setPanelBehavior({ openPanelOnActionClick: false });
    } catch {
      // Ignore if unsupported
    }
  }
});

if (api.contextMenus?.onClicked) {
  api.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === CONTEXT_MENU_ID && info.selectionText && tab?.id !== undefined) {
      api.tabs.sendMessage(
        tab.id,
        {
          type: 'OPEN_OVERLAY_WITH_TEXT',
          text: info.selectionText
        } satisfies ExtensionMessage,
        () => {
          void api.runtime.lastError;
        }
      );
    }
  });
}

// Relay streaming text & batch translation for content scripts (prevents HTTPS -> HTTP Mixed Content blocks)
api.runtime.onConnect.addListener((port) => {
  if (port.name === 'qwen-stream-batch') {
    let ac: AbortController | null = null;
    let disconnected = false;

    port.onDisconnect.addListener(() => {
      disconnected = true;
      ac?.abort();
    });

    port.onMessage.addListener(
      async (msg: {
        type: string;
        blocks?: Array<{ id: string; text: string }>;
        tone?: TranslationTone;
      }) => {
        if (msg.type !== 'START_BATCH' || !Array.isArray(msg.blocks) || msg.blocks.length === 0) {
          return;
        }
        ac?.abort();
        ac = new AbortController();

        try {
          const settings = await loadSettings();
          await streamTranslateBatch(
            settings,
            {
              blocks: msg.blocks,
              tone: msg.tone ?? settings.tone
            },
            {
              onBlock: (block) => {
                if (!disconnected) {
                  port.postMessage({ type: 'BLOCK', block });
                }
              },
              onDone: (summary) => {
                if (!disconnected) {
                  port.postMessage({ type: 'DONE', summary });
                }
              },
              onError: (error) => {
                if (!disconnected) {
                  port.postMessage({ type: 'ERROR', error });
                }
              }
            },
            ac.signal
          );
        } catch (err) {
          if (!disconnected && !(err instanceof DOMException && err.name === 'AbortError')) {
            port.postMessage({
              type: 'ERROR',
              error: err instanceof Error ? err.message : 'Failed to reach local backend'
            });
          }
        }
      }
    );
    return;
  }

  if (port.name !== 'qwen-stream-text') return;

  let ac: AbortController | null = null;
  let disconnected = false;

  port.onDisconnect.addListener(() => {
    disconnected = true;
    ac?.abort();
  });

  port.onMessage.addListener(
    async (msg: {
      type: string;
      text?: string;
      tone?: TranslationTone;
      polishPass?: boolean;
      context?: string;
    }) => {
      if (msg.type !== 'START' || !msg.text) return;

      ac?.abort();
      ac = new AbortController();

      try {
        const settings = await loadSettings();
        await streamTranslateText(
          settings,
          {
            text: msg.text,
            tone: msg.tone ?? settings.tone,
            polishPass: msg.polishPass ?? settings.polishPass,
            jobId: settings.activeJobId,
            context: msg.context
          },
          {
            onPhase: (phase) => {
              if (!disconnected) {
                port.postMessage({ type: 'PHASE', phase });
              }
            },
            onChunk: (delta, fullText, phase) => {
              if (!disconnected) {
                port.postMessage({ type: 'CHUNK', delta, text: fullText, phase });
              }
            },
            onDone: (payload) => {
              if (!disconnected) {
                port.postMessage({ type: 'DONE', payload });
              }
            },
            onError: (error) => {
              if (!disconnected) {
                port.postMessage({ type: 'ERROR', error });
              }
            }
          },
          ac.signal
        );
      } catch (err) {
        if (!disconnected && !(err instanceof DOMException && err.name === 'AbortError')) {
          port.postMessage({
            type: 'ERROR',
            error: err instanceof Error ? err.message : 'Failed to reach local backend'
          });
        }
      }
    }
  );
});

api.runtime.onMessage.addListener((message: ExtensionMessage, sender, sendResponse) => {
  if (message.type === 'OPEN_FULL_PANEL') {
    void openSidePanelOrTab(sender.tab)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (message.type === 'HEALTH_CHECK') {
    void (async () => {
      try {
        const settings = await loadSettings();
        const health = await checkServerHealth({
          backendUrl: message.backendUrl ?? settings.backendUrl,
          serverAuthToken: message.serverAuthToken ?? settings.serverAuthToken,
          llmBaseUrlOverride: message.llmBaseUrlOverride ?? settings.llmBaseUrlOverride,
          llmApiKey: message.llmApiKey ?? settings.llmApiKey,
          llmProvider: message.llmProvider ?? settings.llmProvider
        });
        sendResponse({ ok: true, data: health });
      } catch (err) {
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : 'Health check failed'
        });
      }
    })();
    return true;
  }

  if (message.type === 'API_REQUEST') {
    void (async () => {
      try {
        const settings = await loadSettings();
        const base = (message.backendUrl ?? settings.backendUrl).trim().replace(/\/+$/, '');
        const reqHeaders: Record<string, string> = {};
        if (message.body) reqHeaders['Content-Type'] = 'application/json';
        if (settings.serverAuthToken.trim()) {
          reqHeaders['X-Server-Token'] = settings.serverAuthToken.trim();
        }
        const res = await fetch(`${base}${message.path}`, {
          method: message.method,
          headers: Object.keys(reqHeaders).length > 0 ? reqHeaders : undefined,
          body: message.body ? JSON.stringify(message.body) : undefined
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          sendResponse({
            ok: false,
            error: (data as { error?: string }).error || `HTTP ${res.status}`
          });
          return;
        }
        sendResponse({ ok: true, data });
      } catch (err) {
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : 'Request failed'
        });
      }
    })();
    return true;
  }

  return false;
});
