import { getExtensionApi } from './browser';
import { DEFAULT_SETTINGS, type ExtensionSettings, type TranslationTone } from './types';

const SETTINGS_KEY = 'qwen_translator_settings_v1';

function resolveSavedTone(rawTone: unknown, legacyStyle: unknown): TranslationTone {
  const val = typeof rawTone === 'string' ? rawTone : typeof legacyStyle === 'string' ? legacyStyle : '';
  if (val === 'formal') return 'formal';
  if (val === 'technical') return 'technical';
  if (val === 'faithful' || val === 'literal') return 'faithful';
  return 'natural';
}

export async function loadSettings(): Promise<ExtensionSettings> {
  const api = getExtensionApi();
  try {
    const result = await api.storage.local.get(SETTINGS_KEY);
    const saved = result?.[SETTINGS_KEY] as
      | (Partial<ExtensionSettings> & { style?: string })
      | undefined;
    if (!saved) return { ...DEFAULT_SETTINGS };
    return {
      ...DEFAULT_SETTINGS,
      ...saved,
      tone: resolveSavedTone(saved.tone, saved.style),
      polishPass: Boolean(saved.polishPass),
      serverAuthToken: typeof saved.serverAuthToken === 'string' ? saved.serverAuthToken : '',
      llmApiKey: typeof saved.llmApiKey === 'string' ? saved.llmApiKey : '',
      llmProvider: saved.llmProvider === 'ollama' || saved.llmProvider === 'openai' ? saved.llmProvider : 'server',
      backendUrl: (saved.backendUrl || DEFAULT_SETTINGS.backendUrl).trim().replace(/\/+$/, '')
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
    backendUrl: (patch.backendUrl ?? current.backendUrl).trim().replace(/\/+$/, '')
  };
  await api.storage.local.set({ [SETTINGS_KEY]: next });
  return next;
}
