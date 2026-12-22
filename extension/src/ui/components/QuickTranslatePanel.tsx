import React, { useRef, useState } from 'react';
import { Copy, Check, Sparkles, Square, Trash2 } from 'lucide-react';
import { streamTranslateText } from '../../shared/api';
import type { ExtensionSettings, TranslationTone } from '../../shared/types';

interface QuickTranslatePanelProps {
  settings: ExtensionSettings;
  onUpdateSettings: (patch: Partial<ExtensionSettings>) => Promise<void>;
}

const TONE_OPTIONS: Array<{ value: TranslationTone; label: string }> = [
  { value: 'natural', label: 'Natural' },
  { value: 'formal', label: 'Formal' },
  { value: 'technical', label: 'Technical' },
  { value: 'faithful', label: 'Faithful' }
];

export const QuickTranslatePanel: React.FC<QuickTranslatePanelProps> = ({
  settings,
  onUpdateSettings
}) => {
  const [sourceText, setSourceText] = useState('');
  const [translation, setTranslation] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [phase, setPhase] = useState<'draft' | 'polish'>('draft');
  const [error, setError] = useState<string | null>(null);
  const [meta, setMeta] = useState<string>('');
  const [copied, setCopied] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const handleTranslate = async () => {
    const clean = sourceText.trim();
    if (!clean) return;

    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;

    setStreaming(true);
    setPhase('draft');
    setError(null);
    setTranslation('');
    setMeta('');

    try {
      await streamTranslateText(
        settings,
        {
          text: clean,
          tone: settings.tone,
          polishPass: settings.polishPass,
          jobId: settings.activeJobId
        },
        {
          onPhase: (nextPhase) => setPhase(nextPhase),
          onChunk: (_delta, full, chunkPhase) => {
            if (chunkPhase) setPhase(chunkPhase);
            setTranslation(full);
          },
          onDone: (payload) => {
            setTranslation(payload.translation);
            setMeta(
              payload.cached
                ? `Cached · ${payload.model}`
                : `${(payload.durationMs / 1000).toFixed(1)}s · ${payload.model}${payload.polishPass ? ' · Polished' : ''}`
            );
          },
          onError: (msg) => setError(msg)
        },
        ac.signal
      );
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setError(err instanceof Error ? err.message : 'Translation failed');
      }
    } finally {
      setStreaming(false);
    }
  };

  const handleStop = () => {
    abortRef.current?.abort();
    setStreaming(false);
  };

  const handleCopy = async () => {
    if (!translation) return;
    await navigator.clipboard.writeText(translation);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="glass-card rounded-2xl p-3 flex flex-col gap-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-semibold uppercase tracking-wider text-muted">
            Chinese Input
          </span>
          <select
            aria-label="Rewrite tone"
            value={settings.tone}
            onChange={(e) => void onUpdateSettings({ tone: e.target.value as TranslationTone })}
            className="glass-input min-h-[34px] px-2.5 rounded-lg text-xs font-semibold"
          >
            {TONE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                Tone: {opt.label}
              </option>
            ))}
          </select>
        </div>

        <textarea
          value={sourceText}
          onChange={(e) => setSourceText(e.target.value)}
          rows={5}
          placeholder="Paste or type Chinese text here (e.g., 人工智能正在重塑本地计算体验)…"
          className="glass-input w-full rounded-xl p-3 text-sm leading-relaxed resize-y min-h-[110px]"
        />

        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => {
              setSourceText('');
              setTranslation('');
              setError(null);
              setMeta('');
            }}
            className="glass-btn-secondary min-h-[40px] px-3 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
          >
            <Trash2 className="w-3.5 h-3.5" />
            Clear
          </button>

          {streaming ? (
            <button
              type="button"
              onClick={handleStop}
              className="min-h-[40px] px-4 rounded-xl text-sm font-semibold bg-rose-600 text-white inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Square className="w-3.5 h-3.5 fill-current" />
              Stop
            </button>
          ) : (
            <button
              type="button"
              onClick={handleTranslate}
              disabled={!sourceText.trim()}
              className="glass-btn-primary min-h-[40px] px-4 rounded-xl text-sm font-semibold inline-flex items-center gap-1.5 disabled:opacity-45 cursor-pointer"
            >
              <Sparkles className="w-4 h-4" />
              Translate
            </button>
          )}
        </div>
      </div>

      {(translation || error || streaming) && (
        <div className="glass-card rounded-2xl p-3 flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold uppercase tracking-wider text-muted">
              English Output
            </span>
            <div className="flex items-center gap-2">
              {meta && <span className="text-[11px] text-muted">{meta}</span>}
              <button
                type="button"
                onClick={handleCopy}
                disabled={!translation}
                className="glass-btn-secondary min-h-[34px] px-2.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1 disabled:opacity-40 cursor-pointer"
              >
                {copied ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                {copied ? 'Copied' : 'Copy'}
              </button>
            </div>
          </div>

          {error ? (
            <div className="rounded-xl p-3 text-xs bg-rose-500/15 text-rose-500 border border-rose-500/30">
              {error}
            </div>
          ) : (
            <div className="text-sm leading-relaxed whitespace-pre-wrap break-words min-h-[60px]">
              {translation ||
                (streaming
                  ? phase === 'polish'
                    ? 'Polishing English phrasing…'
                    : 'Rewriting into natural English with Qwen2.5-7B…'
                  : '')}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
