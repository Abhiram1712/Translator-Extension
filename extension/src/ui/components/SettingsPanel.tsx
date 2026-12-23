import React, { useEffect, useState } from 'react';
import { CheckCircle2, AlertTriangle, Server, Sliders, Wifi } from 'lucide-react';
import { checkServerHealth } from '../../shared/api';
import type {
  ExtensionSettings,
  HealthResponse,
  LLMProviderSetting,
  PageDisplayMode,
  ThemeMode,
  TranslationTone
} from '../../shared/types';

interface SettingsPanelProps {
  settings: ExtensionSettings;
  onSave: (patch: Partial<ExtensionSettings>) => Promise<void>;
}

export const SettingsPanel: React.FC<SettingsPanelProps> = ({ settings, onSave }) => {
  const [draft, setDraft] = useState<ExtensionSettings>(settings);
  const [testing, setTesting] = useState(false);
  const [savedFlag, setSavedFlag] = useState(false);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  useEffect(() => {
    setDraft(settings);
  }, [settings]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    await onSave(draft);
    setSavedFlag(true);
    setTimeout(() => setSavedFlag(false), 1800);
  };

  const handleTestConnection = async () => {
    setTesting(true);
    setTestError(null);
    setHealth(null);
    try {
      const res = await checkServerHealth(draft);
      setHealth(res);
    } catch (err) {
      setTestError(err instanceof Error ? err.message : 'Unable to reach backend server');
    } finally {
      setTesting(false);
    }
  };

  return (
    <form onSubmit={(e) => void handleSave(e)} className="flex flex-col gap-3">
      <div className="glass-card rounded-2xl p-3.5 flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-bold flex items-center gap-1.5">
            <Server className="w-4 h-4 text-sky-500" />
            Backend & Inference Endpoint
          </h2>
          <button
            type="button"
            onClick={() => void handleTestConnection()}
            disabled={testing}
            className="glass-btn-secondary min-h-[34px] px-3 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
          >
            <Wifi className={`w-3.5 h-3.5 ${testing ? 'animate-pulse' : ''}`} />
            {testing ? 'Testing…' : 'Test'}
          </button>
        </div>

        <label className="flex flex-col gap-1 text-xs">
          <span className="font-semibold">Proxy Server URL (Local, Cloudflare Worker, or Render HTTPS)</span>
          <input
            type="url"
            value={draft.backendUrl}
            onChange={(e) => setDraft({ ...draft, backendUrl: e.target.value })}
            placeholder="https://translator-extension.<subdomain>.workers.dev"
            className="glass-input rounded-xl px-3 py-2.5 text-xs font-mono"
          />
          <div className="flex flex-wrap gap-1.5 pt-0.5">
            <button
              type="button"
              onClick={() => setDraft({ ...draft, backendUrl: 'http://localhost:8787' })}
              className="glass-btn-secondary px-2.5 py-1 rounded-md text-[11px] cursor-pointer"
            >
              PC Default (localhost:8787)
            </button>
            <button
              type="button"
              onClick={() =>
                setDraft({ ...draft, backendUrl: 'https://translator-extension.workers.dev' })
              }
              className="glass-btn-secondary px-2.5 py-1 rounded-md text-[11px] cursor-pointer"
            >
              Cloudflare Worker
            </button>
            <button
              type="button"
              onClick={() => setDraft({ ...draft, backendUrl: 'https://qwen-translator-server.onrender.com' })}
              className="glass-btn-secondary px-2.5 py-1 rounded-md text-[11px] cursor-pointer"
            >
              Render Cloud Example
            </button>
            <button
              type="button"
              onClick={() => setDraft({ ...draft, backendUrl: 'http://192.168.1.100:8787' })}
              className="glass-btn-secondary px-2.5 py-1 rounded-md text-[11px] cursor-pointer"
            >
              LAN Example (192.168.x.x)
            </button>
          </div>
        </label>

        <label className="flex flex-col gap-1 text-xs">
          <span className="font-semibold">Server Access Token (optional, if SERVER_AUTH_TOKEN is set on Cloudflare/Render)</span>
          <input
            type="password"
            value={draft.serverAuthToken}
            onChange={(e) => setDraft({ ...draft, serverAuthToken: e.target.value })}
            placeholder="Leave empty if server has no SERVER_AUTH_TOKEN"
            autoComplete="off"
            className="glass-input rounded-xl px-3 py-2 text-xs font-mono"
          />
        </label>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-semibold">LLM Model Override (optional)</span>
            <input
              type="text"
              value={draft.model}
              onChange={(e) => setDraft({ ...draft, model: e.target.value })}
              placeholder="Server default (e.g. gemini-3.5-flash-lite)"
              className="glass-input rounded-xl px-3 py-2.5 text-xs font-mono"
            />
          </label>

          <label className="flex flex-col gap-1 text-xs">
            <span className="font-semibold">Provider</span>
            <select
              value={draft.llmProvider}
              onChange={(e) =>
                setDraft({ ...draft, llmProvider: e.target.value as LLMProviderSetting })
              }
              className="glass-input rounded-xl px-3 py-2.5 text-xs"
            >
              <option value="server">Use Server .env Default</option>
              <option value="ollama">Ollama (/api/chat)</option>
              <option value="openai">OpenAI / Gemini AI Studio</option>
            </select>
          </label>
        </div>

        <label className="flex flex-col gap-1 text-xs">
          <span className="font-semibold">Optional Upstream LLM URL Override</span>
          <input
            type="text"
            value={draft.llmBaseUrlOverride}
            onChange={(e) => setDraft({ ...draft, llmBaseUrlOverride: e.target.value })}
            placeholder="Empty = server .env (e.g. https://generativelanguage.googleapis.com/v1beta/openai)"
            className="glass-input rounded-xl px-3 py-2 text-xs font-mono"
          />
          <div className="flex flex-wrap gap-1.5 pt-0.5">
            <button
              type="button"
              onClick={() =>
                setDraft({
                  ...draft,
                  llmProvider: 'server',
                  llmBaseUrlOverride: '',
                  llmApiKey: '',
                  model: ''
                })
              }
              className="glass-btn-secondary px-2.5 py-1 rounded-md text-[11px] cursor-pointer"
            >
              Use Server .env
            </button>
            <button
              type="button"
              onClick={() =>
                setDraft({
                  ...draft,
                  llmProvider: 'openai',
                  llmBaseUrlOverride: 'https://generativelanguage.googleapis.com/v1beta/openai',
                  model: 'gemini-3.5-flash-lite'
                })
              }
              className="glass-btn-secondary px-2.5 py-1 rounded-md text-[11px] cursor-pointer"
            >
              Gemini AI Studio
            </button>
            <button
              type="button"
              onClick={() =>
                setDraft({
                  ...draft,
                  llmProvider: 'ollama',
                  llmBaseUrlOverride: 'http://localhost:11434',
                  llmApiKey: '',
                  model: 'qwen2.5:7b-instruct-q4_K_M'
                })
              }
              className="glass-btn-secondary px-2.5 py-1 rounded-md text-[11px] cursor-pointer"
            >
              Local Ollama
            </button>
          </div>
        </label>

        <label className="flex flex-col gap-1 text-xs">
          <span className="font-semibold">Optional API Key Override (LLM_API_KEY)</span>
          <input
            type="password"
            value={draft.llmApiKey}
            onChange={(e) => setDraft({ ...draft, llmApiKey: e.target.value })}
            placeholder="Leave empty to use server .env LLM_API_KEY"
            autoComplete="off"
            className="glass-input rounded-xl px-3 py-2 text-xs font-mono"
          />
        </label>

        {health && (
          <div className="rounded-xl p-2.5 text-xs bg-emerald-500/15 border border-emerald-500/30 flex flex-col gap-1">
            <div className="font-semibold flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400">
              <CheckCircle2 className="w-4 h-4" />
              Server Connected · Default: {health.defaultModel}
            </div>
            <div className="text-muted">
              LLM ({health.llm.provider} @ {health.llm.baseUrl}):{' '}
              {health.llm.reachable ? 'Reachable' : `Unreachable (${health.llm.error})`}
              {health.llm.hasApiKey ? ' · API key set' : ''}
            </div>
            {health.llm.models.length > 0 && (
              <div className="flex flex-wrap gap-1 pt-1">
                {health.llm.models.slice(0, 6).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setDraft({ ...draft, model: m })}
                    className="glass-btn-secondary px-2 py-0.5 rounded text-[11px] font-mono cursor-pointer"
                  >
                    {m}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {testError && (
          <div className="rounded-xl p-2.5 text-xs bg-rose-500/15 border border-rose-500/30 text-rose-500 flex items-center gap-1.5">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{testError}</span>
          </div>
        )}
      </div>

      <div className="glass-card rounded-2xl p-3.5 flex flex-col gap-3">
        <h2 className="text-sm font-bold flex items-center gap-1.5">
          <Sliders className="w-4 h-4 text-sky-500" />
          Chunking & UI Preferences
        </h2>

        <label className="flex flex-col gap-1 text-xs">
          <div className="flex items-center justify-between">
            <span className="font-semibold">Document Chunk Target Size</span>
            <span className="font-mono font-bold">{draft.chunkTargetTokens} tokens</span>
          </div>
          <input
            type="range"
            min={1500}
            max={2200}
            step={50}
            value={draft.chunkTargetTokens}
            onChange={(e) =>
              setDraft({ ...draft, chunkTargetTokens: Number.parseInt(e.target.value, 10) })
            }
            className="w-full accent-sky-500"
          />
          <div className="flex justify-between text-[11px] text-muted">
            <span>1500 (safer)</span>
            <span>1850 (balanced)</span>
            <span>2200 (fewer calls)</span>
          </div>
        </label>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
          <label className="flex flex-col gap-1 text-xs">
            <span className="font-semibold">Page Mode</span>
            <select
              value={draft.pageDisplayMode}
              onChange={(e) =>
                setDraft({ ...draft, pageDisplayMode: e.target.value as PageDisplayMode })
              }
              className="glass-input rounded-xl px-2.5 py-2 text-xs"
            >
              <option value="in-place">In-Place English</option>
              <option value="bilingual">In-Place Bilingual</option>
              <option value="side-panel">Side-by-Side Panel</option>
            </select>
          </label>

          <label className="flex flex-col gap-1 text-xs">
            <span className="font-semibold">Rewrite Tone</span>
            <select
              value={draft.tone}
              onChange={(e) =>
                setDraft({ ...draft, tone: e.target.value as TranslationTone })
              }
              className="glass-input rounded-xl px-2.5 py-2 text-xs"
            >
              <option value="natural">Natural (Idiomatic)</option>
              <option value="formal">Formal (Editorial)</option>
              <option value="technical">Technical (Precise)</option>
              <option value="faithful">Faithful (Close)</option>
            </select>
          </label>

          <label className="flex flex-col gap-1 text-xs">
            <span className="font-semibold">Theme</span>
            <select
              value={draft.theme}
              onChange={(e) => setDraft({ ...draft, theme: e.target.value as ThemeMode })}
              className="glass-input rounded-xl px-2.5 py-2 text-xs"
            >
              <option value="auto">Auto (System)</option>
              <option value="dark">Dark Glass</option>
              <option value="light">Light Glass</option>
            </select>
          </label>
        </div>

        <label className="flex items-center justify-between gap-3 py-1 text-xs cursor-pointer">
          <div className="flex flex-col">
            <span className="font-semibold">Polish Pass (Higher Quality, Slower)</span>
            <span className="text-[11px] text-muted">
              Adds a second English-only editing pass to smooth grammar and cadence
            </span>
          </div>
          <input
            type="checkbox"
            checked={draft.polishPass}
            onChange={(e) => setDraft({ ...draft, polishPass: e.target.checked })}
            className="w-5 h-5 accent-sky-500 shrink-0"
          />
        </label>

        <label className="flex items-center justify-between gap-3 py-1 text-xs cursor-pointer">
          <div className="flex flex-col">
            <span className="font-semibold">Auto-translate Chinese pages</span>
            <span className="text-[11px] text-muted">
              Automatically detect Chinese pages on load and stream visible text first
            </span>
          </div>
          <input
            type="checkbox"
            checked={draft.autoTranslatePages}
            onChange={(e) => setDraft({ ...draft, autoTranslatePages: e.target.checked })}
            className="w-5 h-5 accent-sky-500 shrink-0"
          />
        </label>

        {Object.keys(draft.siteRules).length > 0 && (
          <div className="flex flex-col gap-1.5 pt-1 border-t border-slate-500/15">
            <span className="text-xs font-semibold">Site Rules (Allowlist / Blocklist)</span>
            <div className="flex flex-col gap-1 max-h-[120px] overflow-y-auto">
              {Object.entries(draft.siteRules).map(([host, rule]) => (
                <div
                  key={host}
                  className="glass-input rounded-lg px-2.5 py-1.5 flex items-center justify-between gap-2 text-xs"
                >
                  <span className="font-mono truncate">{host}</span>
                  <div className="flex items-center gap-2 shrink-0">
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                        rule === 'always'
                          ? 'bg-emerald-500/20 text-emerald-500'
                          : 'bg-rose-500/20 text-rose-500'
                      }`}
                    >
                      {rule}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        const next = { ...draft.siteRules };
                        delete next[host];
                        setDraft({ ...draft, siteRules: next });
                      }}
                      className="text-[11px] text-muted hover:text-rose-500 cursor-pointer"
                    >
                      Remove
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        <label className="flex items-center justify-between gap-3 py-1 text-xs cursor-pointer">
          <span className="font-semibold">Show floating "译 Translate" pill on Chinese selection</span>
          <input
            type="checkbox"
            checked={draft.showFloatingPill}
            onChange={(e) => setDraft({ ...draft, showFloatingPill: e.target.checked })}
            className="w-5 h-5 accent-sky-500 shrink-0"
          />
        </label>

        <button
          type="submit"
          className="glass-btn-primary min-h-[42px] rounded-xl text-sm font-semibold cursor-pointer"
        >
          {savedFlag ? 'Settings Saved ✓' : 'Save Settings'}
        </button>
      </div>
    </form>
  );
};
