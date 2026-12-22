/**
 * Cross-browser WebExtension helper wrapping chrome.* / browser.* APIs
 * with safe feature detection for desktop (Chrome/Edge/Brave/Firefox) and mobile (Kiwi/Edge/Firefox Android).
 */

declare const browser: typeof chrome | undefined;

export function getExtensionApi(): typeof chrome {
  if (typeof browser !== 'undefined' && browser?.runtime) {
    return browser;
  }
  return chrome;
}

export function hasSidePanelSupport(): boolean {
  const api = getExtensionApi();
  return Boolean(api.sidePanel && typeof api.sidePanel.open === 'function');
}

export async function getActiveTab(): Promise<chrome.tabs.Tab | undefined> {
  const api = getExtensionApi();
  const tabs = await api.tabs.query({ active: true, currentWindow: true });
  return tabs[0];
}

export async function sendMessageToTab<T = unknown>(
  tabId: number,
  message: unknown
): Promise<T> {
  const api = getExtensionApi();
  return new Promise<T>((resolve, reject) => {
    api.tabs.sendMessage(tabId, message, (response) => {
      const err = api.runtime.lastError;
      if (err) {
        reject(new Error(err.message));
        return;
      }
      resolve(response as T);
    });
  });
}

export async function sendRuntimeMessage<T = unknown>(message: unknown): Promise<T> {
  const api = getExtensionApi();
  return new Promise<T>((resolve, reject) => {
    api.runtime.sendMessage(message, (response) => {
      const err = api.runtime.lastError;
      if (err) {
        reject(new Error(err.message));
        return;
      }
      resolve(response as T);
    });
  });
}

export async function openSidePanelOrTab(tab?: chrome.tabs.Tab): Promise<void> {
  const api = getExtensionApi();
  if (hasSidePanelSupport() && tab?.windowId !== undefined) {
    try {
      await api.sidePanel.open({ windowId: tab.windowId });
      return;
    } catch {
      // Fallback to opening full-screen tab on browsers/mobile without sidePanel UI
    }
  }
  const url = api.runtime.getURL('sidepanel.html');
  await api.tabs.create({ url });
}
