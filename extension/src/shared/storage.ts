import { getExtensionApi } from './browser';
import {
  DEFAULT_SETTINGS,
  type ExtensionSettings,
  type SiteRule,
  type TranslationTone
} from './types';

const SETTINGS_KEY = 'qwen_translator_settings_v1';
const SYNC_PREFS_KEY = 'qwen_translator_sync_prefs_v1';

interface SyncPrefs {
  autoTranslatePages?: boolean;
  siteRules?: Record<string, SiteRule>;
  tone?: TranslationTone;
}

function resolveSavedTone(rawTone: unknown, legacyStyle: unknown): TranslationTone {
  const val = typeof rawTone === 'string' ? rawTone : typeof legacyStyle === 'string' ? legacyStyle : '';
  if (val === 'formal') return 'formal';
  if (val === 'technical') return 'technical';
  if (val === 'faithful' || val === 'literal') return 'faithful';
  return 'natural';
}

function normalizeSiteRules(raw: unknown): Record<string, SiteRule> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const clean: Record<string, SiteRule> = {};
  for (const [host, rule] of Object.entries(raw as Record<string, unknown>)) {
    const cleanHost = host.trim().toLowerCase();
    if (!cleanHost) continue;
    if (rule === 'always' || rule === 'never') {
      clean[cleanHost] = rule;
    }
  }
  return clean;
}

export async function loadSettings(): Promise<ExtensionSettings> {
  const api = getExtensionApi();
  try {
    const [localRes, syncRes] = await Promise.all([
      api.storage.local.get(SETTINGS_KEY).catch(() => ({})),
      api.storage.sync ? api.storage.sync.get(SYNC_PREFS_KEY).catch(() => ({})) : Promise.resolve({})
    ]);

    const saved = (localRes as Record<string, unknown>)?.[SETTINGS_KEY] as
      | (Partial<ExtensionSettings> & { style?: string })
      | undefined;
    const syncPrefs = (syncRes as Record<string, unknown>)?.[SYNC_PREFS_KEY] as
      | SyncPrefs
      | undefined;

    const mergedSiteRules = {
      ...normalizeSiteRules(saved?.siteRules),
      ...normalizeSiteRules(syncPrefs?.siteRules)
    };

    const autoTranslatePages =
      typeof syncPrefs?.autoTranslatePages === 'boolean'
        ? syncPrefs.autoTranslatePages
        : typeof saved?.autoTranslatePages === 'boolean'
          ? saved.autoTranslatePages
          : DEFAULT_SETTINGS.autoTranslatePages;

    const tone = resolveSavedTone(syncPrefs?.tone ?? saved?.tone, saved?.style);

    return {
      ...DEFAULT_SETTINGS,
      ...saved,
      tone,
      autoTranslatePages,
      siteRules: mergedSiteRules,
      polishPass: Boolean(saved?.polishPass),
      serverAuthToken: typeof saved?.serverAuthToken === 'string' ? saved.serverAuthToken : '',
      llmApiKey: typeof saved?.llmApiKey === 'string' ? saved.llmApiKey : '',
      llmProvider:
        saved?.llmProvider === 'ollama' || saved?.llmProvider === 'openai'
          ? saved.llmProvider
          : 'server',
      backendUrl: (saved?.backendUrl || DEFAULT_SETTINGS.backendUrl).trim().replace(/\/+$/, '')
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export async function saveSettings(
  patch: Partial<ExtensionSettings>
): Promise<ExtensionSettings> {
  const api = getExtensionApi();
  const current = await loadSettings();
  const next: ExtensionSettings = {
    ...current,
    ...patch,
    siteRules: patch.siteRules ? normalizeSiteRules(patch.siteRules) : current.siteRules,
    backendUrl: (patch.backendUrl ?? current.backendUrl).trim().replace(/\/+$/, '')
  };

  await api.storage.local.set({ [SETTINGS_KEY]: next });

  // Store auto-translate toggle, site allow/blocklist, and default tone in chrome.storage.sync
  if (api.storage.sync) {
    const syncPayload: SyncPrefs = {
      autoTranslatePages: next.autoTranslatePages,
      siteRules: next.siteRules,
      tone: next.tone
    };
    await api.storage.sync.set({ [SYNC_PREFS_KEY]: syncPayload }).catch(() => undefined);
  }

  return next;
}

export function getEffectiveSiteRule(
  settings: Pick<ExtensionSettings, 'siteRules'>,
  hostname: string
): SiteRule | null {
  const clean = hostname.trim().toLowerCase();
  if (!clean) return null;
  return settings.siteRules[clean] ?? null;
}

export async function updateSiteRule(
  hostname: string,
  rule: SiteRule | null
): Promise<ExtensionSettings> {
  const clean = hostname.trim().toLowerCase();
  const current = await loadSettings();
  const nextRules = { ...current.siteRules };
  if (rule === null) {
    delete nextRules[clean];
  } else {
    nextRules[clean] = rule;
  }
  return saveSettings({ siteRules: nextRules });
}
