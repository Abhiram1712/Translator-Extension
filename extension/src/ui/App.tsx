import React, { useCallback, useEffect, useState } from 'react';
import {
  BookOpen,
  FileText,
  Globe,
  PanelRightOpen,
  Settings as SettingsIcon,
  Sparkles
} from 'lucide-react';
import { checkServerHealth } from '../shared/api';
import { getActiveTab, openSidePanelOrTab, sendMessageToTab } from '../shared/browser';
import { loadSettings, saveSettings } from '../shared/storage';
import {
  DEFAULT_SETTINGS,
  type ExtensionMessage,
  type ExtensionSettings,
  type TranslationTone
} from '../shared/types';
import { DocumentPanel } from './components/DocumentPanel';
import { GlossaryPanel } from './components/GlossaryPanel';
import { PagePanel } from './components/PagePanel';
import { QuickTranslatePanel } from './components/QuickTranslatePanel';
import { SettingsPanel } from './components/SettingsPanel';

type TabKey = 'page' | 'text' | 'docs' | 'glossary' | 'settings';

interface AppProps {
  surface: 'popup' | 'sidepanel';
}

export const App: React.FC<AppProps> = ({ surface }) => {
  const [settings, setSettings] = useState<ExtensionSettings>(DEFAULT_SETTINGS);
  const [loaded, setLoaded] = useState(false);
  const [activeTab, setActiveTab] = useState<TabKey>('page');
  const [serverOnline, setServerOnline] = useState<boolean | null>(null);
  const [serverInfo, setServerInfo] = useState<{ model: string; provider: string } | null>(null);

  const probeHealth = useCallback(async (s: ExtensionSettings) => {
    try {
      const res = await checkServerHealth(s);
      setServerOnline(res.llm.reachable);
      setServerInfo({
        model: s.model.trim() || res.defaultModel,
        provider: res.llm.provider
      });
    } catch {
      setServerOnline(false);
    }
  }, []);

  useEffect(() => {
    void (async () => {
      const s = await loadSettings();
      setSettings(s);
      setLoaded(true);
      void probeHealth(s);
    })();
  }, [probeHealth]);

  const handleSaveSettings = async (patch: Partial<ExtensionSettings>) => {
    const next = await saveSettings(patch);
    setSettings(next);
    void probeHealth(next);

    const tab = await getActiveTab().catch(() => undefined);
    if (tab?.id !== undefined) {
      await sendMessageToTab(tab.id, {
        type: 'SETTINGS_UPDATED',
        settings: next
      } satisfies ExtensionMessage).catch(() => undefined);
    }
  };

  const handleJobActivated = (jobId: string) => {
    void handleSaveSettings({ activeJobId: jobId });
  };

  const handleOpenPanel = async () => {
    const tab = await getActiveTab().catch(() => undefined);
    await openSidePanelOrTab(tab);
    if (surface === 'popup') {
      window.close();
    }
  };

  if (!loaded) {
    const toneOptions: Array<{ value: TranslationTone; label: string }> = [
    { value: 'natural', label: 'Natural' },
    { value: 'formal', label: 'Formal' },
    { value: 'technical', label: 'Technical' },
    { value: 'faithful', label: 'Faithful' }
  ];

  return (
      <div className="qwen-ui-shell min-h-screen flex items-center justify-center p-6 text-xs text-muted">
        Loading Qwen Translator…
      </div>
    );
  }

  const navItems: Array<{ key: TabKey; label: string; icon: React.ReactNode }> = [
    { key: 'page', label: 'Page', icon: <Globe className="w-4 h-4" /> },
    { key: 'text', label: 'Text', icon: <Sparkles className="w-4 h-4" /> },
    { key: 'docs', label: 'Docs', icon: <FileText className="w-4 h-4" /> },
    { key: 'glossary', label: 'Glossary', icon: <BookOpen className="w-4 h-4" /> },
    { key: 'settings', label: 'Settings', icon: <SettingsIcon className="w-4 h-4" /> }
  ];

  const toneOptions: Array<{ value: TranslationTone; label: string }> = [
    { value: 'natural', label: 'Natural' },
    { value: 'formal', label: 'Formal' },
    { value: 'technical', label: 'Technical' },
    { value: 'faithful', label: 'Faithful' }
  ];

  return (
    <div
      className="qwen-ui-shell min-h-screen flex flex-col"
      data-theme={settings.theme}
    >
      <div
        className={`w-full mx-auto flex flex-col gap-3 p-3 flex-1 ${
          surface === 'sidepanel' ? 'max-w-4xl sm:p-4' : 'max-w-lg'
        }`}
      >
        <header className="glass-card-strong rounded-2xl px-3.5 py-2.5 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-xl bg-gradient-to-br from-blue-600 to-sky-500 text-white font-bold text-sm flex items-center justify-center shrink-0 shadow-sm">
              译
            </div>
            <div className="min-w-0">
              <h1 className="text-sm font-bold leading-tight truncate">
                Qwen ZH → EN Translator
              </h1>
              <div className="flex items-center gap-1.5 text-[11px] text-muted truncate">
                <span
                  className={`inline-block w-2 h-2 rounded-full ${
                    serverOnline === true
                      ? 'bg-emerald-500'
                      : serverOnline === false
                        ? 'bg-rose-500'
                        : 'bg-amber-400 animate-pulse'
                  }`}
                />
                <span className="truncate">
                  {serverOnline === true
                    ? `${settings.model.trim() || serverInfo?.model || 'Server Default'} · ${serverInfo?.provider ?? '8K ctx'}`
                    : serverOnline === false
                      ? 'Backend offline (check Settings)'
                      : 'Checking local server…'}
                </span>
              </div>
            </div>
          </div>

          {surface === 'popup' && (
            <button
              type="button"
              onClick={() => void handleOpenPanel()}
              title="Open Side Panel / Full Tab"
              className="glass-btn-secondary min-h-[36px] px-2.5 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 shrink-0 cursor-pointer"
            >
              <PanelRightOpen className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Expand</span>
            </button>
          )}
        </header>

        <nav
          className="glass-card rounded-2xl p-1 grid grid-cols-5 gap-1"
          aria-label="Translator sections"
        >
          {navItems.map((item) => {
            const active = activeTab === item.key;
            const toneOptions: Array<{ value: TranslationTone; label: string }> = [
    { value: 'natural', label: 'Natural' },
    { value: 'formal', label: 'Formal' },
    { value: 'technical', label: 'Technical' },
    { value: 'faithful', label: 'Faithful' }
  ];

  return (
              <button
                key={item.key}
                type="button"
                onClick={() => setActiveTab(item.key)}
                className={`min-h-[42px] px-1.5 py-1.5 rounded-xl text-[11px] font-semibold flex flex-col sm:flex-row items-center justify-center gap-1 transition cursor-pointer ${
                  active
                    ? 'glass-btn-primary shadow-sm'
                    : 'text-muted hover:opacity-90'
                }`}
              >
                {item.icon}
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="glass-card rounded-2xl px-2.5 py-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-[11px] font-semibold text-muted mr-0.5">Tone:</span>
            {toneOptions.map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() => void handleSaveSettings({ tone: opt.value })}
                className={`min-h-[30px] px-2.5 rounded-full text-[11px] font-semibold transition cursor-pointer ${
                  settings.tone === opt.value
                    ? 'glass-btn-primary shadow-sm'
                    : 'glass-btn-secondary text-muted'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {settings.polishPass && (
            <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-300 border border-amber-500/30">
              Polish ON
            </span>
          )}
        </div>

        <main className="flex-1 flex flex-col">
          {activeTab === 'page' && (
            <PagePanel
              settings={settings}
              onJobActivated={handleJobActivated}
              onUpdateSettings={handleSaveSettings}
            />
          )}
          {activeTab === 'text' && (
            <QuickTranslatePanel settings={settings} onUpdateSettings={handleSaveSettings} />
          )}
          {activeTab === 'docs' && (
            <DocumentPanel
              settings={settings}
              onJobActivated={handleJobActivated}
              onUpdateSettings={handleSaveSettings}
            />
          )}
          {activeTab === 'glossary' && <GlossaryPanel settings={settings} />}
          {activeTab === 'settings' && (
            <SettingsPanel settings={settings} onSave={handleSaveSettings} />
          )}
        </main>
      </div>
    </div>
  );
};
