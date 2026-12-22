import React, { useEffect, useRef, useState } from 'react';
import { Copy, Check, Download, FileText, Upload, StopCircle, Play } from 'lucide-react';
import {
  cancelDocumentJob,
  getDocumentStatus,
  startDocumentTranslation
} from '../../shared/api';
import type { ExtensionSettings, TranslationJob } from '../../shared/types';

interface DocumentPanelProps {
  settings: ExtensionSettings;
  onJobActivated: (jobId: string) => void;
  onUpdateSettings: (patch: Partial<ExtensionSettings>) => Promise<void>;
}

export const DocumentPanel: React.FC<DocumentPanelProps> = ({
  settings,
  onJobActivated,
  onUpdateSettings
}) => {
  const [title, setTitle] = useState('Document Translation');
  const [text, setText] = useState('');
  const [job, setJob] = useState<TranslationJob | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pollTimerRef = useRef<number | null>(null);

  const stopPolling = () => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  useEffect(() => () => stopPolling(), []);

  const handleFileUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const content = await file.text();
    setTitle(file.name.replace(/\.(txt|md)$/i, '') || 'Uploaded Document');
    setText(content);
    setError(null);
  };

  const pollJob = (jobId: string) => {
    stopPolling();
    const tick = async () => {
      try {
        const latest = await getDocumentStatus(settings, jobId);
        setJob(latest);
        if (latest.status === 'queued' || latest.status === 'running') {
          pollTimerRef.current = window.setTimeout(() => void tick(), 950);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Status polling failed');
      }
    };
    void tick();
  };

  const handleStart = async () => {
    const clean = text.trim();
    if (!clean) return;
    setError(null);
    stopPolling();

    try {
      const started = await startDocumentTranslation(settings, {
        title: title.trim() || 'Document Translation',
        text: clean
      });
      onJobActivated(started.jobId);
      pollJob(started.jobId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start document job');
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
    }
  };

  const handleDownload = (ext: 'md' | 'txt') => {
    if (!job?.partialOutput) return;
    const safeTitle = (job.title || 'translation').replace(/[^a-zA-Z0-9\u4e00-\u9fff_-]+/g, '_');
    const blob = new Blob([job.partialOutput], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${safeTitle}-en.${ext}`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleCopy = async () => {
    if (!job?.partialOutput) return;
    await navigator.clipboard.writeText(job.partialOutput);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  const isRunning = job?.status === 'queued' || job?.status === 'running';

  return (
    <div className="flex flex-col gap-3">
      <div className="glass-card rounded-2xl p-3.5 flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold uppercase tracking-wider text-muted inline-flex items-center gap-1.5">
            <FileText className="w-3.5 h-3.5" />
            Long Document / File (.txt, .md)
          </span>
          <input
            ref={fileInputRef}
            type="file"
            accept=".txt,.md,text/plain,text/markdown"
            onChange={(e) => void handleFileUpload(e)}
            className="hidden"
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="glass-btn-secondary min-h-[34px] px-3 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
          >
            <Upload className="w-3.5 h-3.5" />
            Upload File
          </button>
        </div>

        <input
          type="text"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Document title"
          className="glass-input w-full rounded-xl px-3 py-2 text-xs font-medium"
        />

        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={5}
          placeholder="Paste long Chinese Markdown or plain text here, or upload a .txt / .md file…"
          className="glass-input w-full rounded-xl p-3 text-sm leading-relaxed resize-y min-h-[110px]"
        />

        <label className="flex items-center justify-between gap-3 py-1 px-1 text-xs cursor-pointer">
          <div className="flex flex-col">
            <span className="font-semibold">Polish Pass (Higher Quality, Slower)</span>
            <span className="text-[11px] text-muted">
              Runs an English-only editing pass to smooth grammar and cadence
            </span>
          </div>
          <input
            type="checkbox"
            checked={settings.polishPass}
            onChange={(e) => void onUpdateSettings({ polishPass: e.target.checked })}
            className="w-5 h-5 accent-sky-500 shrink-0"
          />
        </label>

        <div className="flex items-center justify-between gap-2">
          <span className="text-xs text-muted">
            {text.length.toLocaleString()} chars · chunk target {settings.chunkTargetTokens} tok
          </span>

          {isRunning ? (
            <button
              type="button"
              onClick={handleCancel}
              className="min-h-[40px] px-4 rounded-xl text-xs font-semibold bg-rose-600 text-white inline-flex items-center gap-1.5 cursor-pointer"
            >
              <StopCircle className="w-4 h-4" />
              Stop Job
            </button>
          ) : (
            <button
              type="button"
              onClick={handleStart}
              disabled={!text.trim()}
              className="glass-btn-primary min-h-[40px] px-4 rounded-xl text-sm font-semibold inline-flex items-center gap-1.5 disabled:opacity-45 cursor-pointer"
            >
              <Play className="w-4 h-4" />
              Translate Document
            </button>
          )}
        </div>

        {error && (
          <div className="rounded-xl p-2.5 text-xs bg-rose-500/15 text-rose-500 border border-rose-500/30">
            {error}
          </div>
        )}
      </div>

      {job && (
        <div className="glass-card rounded-2xl p-3.5 flex flex-col gap-2.5">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-semibold">
              Status: <span className="uppercase">{job.status}</span> ({job.progress}%)
            </span>
            <span className="text-muted">
              {job.completedChunks}/{job.totalChunks} chunks · {Object.keys(job.glossary).length} glossary terms
            </span>
          </div>

          <div className="w-full h-2 rounded-full bg-slate-500/20 overflow-hidden">
            <div
              className="h-full bg-gradient-to-r from-blue-600 to-emerald-400 transition-all duration-300"
              style={{ width: `${job.progress}%` }}
            />
          </div>

          {job.error && (
            <div className="rounded-xl p-2.5 text-xs bg-rose-500/15 text-rose-500 border border-rose-500/30">
              {job.error}
            </div>
          )}

          {job.partialOutput && (
            <>
              <div className="glass-input rounded-xl p-3 text-sm leading-relaxed whitespace-pre-wrap max-h-[260px] overflow-y-auto">
                {job.partialOutput}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleCopy}
                  className="glass-btn-secondary min-h-[38px] px-3 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  {copied ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
                  {copied ? 'Copied' : 'Copy'}
                </button>
                <button
                  type="button"
                  onClick={() => handleDownload('md')}
                  className="glass-btn-secondary min-h-[38px] px-3 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  Export .md
                </button>
                <button
                  type="button"
                  onClick={() => handleDownload('txt')}
                  className="glass-btn-secondary min-h-[38px] px-3 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  Export .txt
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
};
