import React, { useCallback, useEffect, useState } from 'react';
import { BookOpen, Lock, Unlock, Plus, RefreshCw, Search, Trash2 } from 'lucide-react';
import { getGlossary, updateGlossaryEntry } from '../../shared/api';
import type { ExtensionSettings, GlossaryResponse } from '../../shared/types';

interface GlossaryPanelProps {
  settings: ExtensionSettings;
}

export const GlossaryPanel: React.FC<GlossaryPanelProps> = ({ settings }) => {
  const [data, setData] = useState<GlossaryResponse | null>(null);
  const [search, setSearch] = useState('');
  const [newTerm, setNewTerm] = useState('');
  const [newTranslation, setNewTranslation] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const jobId = settings.activeJobId || 'default';

  const fetchGlossary = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await getGlossary(settings, jobId);
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load glossary');
    } finally {
      setLoading(false);
    }
  }, [settings, jobId]);

  useEffect(() => {
    void fetchGlossary();
  }, [fetchGlossary]);

  const handleAddTerm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTerm.trim() || !newTranslation.trim()) return;
    setError(null);
    try {
      const res = await updateGlossaryEntry(settings, {
        jobId,
        term: newTerm.trim(),
        translation: newTranslation.trim(),
        locked: true
      });
      setData(res);
      setNewTerm('');
      setNewTranslation('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save term');
    }
  };

  const handleToggleLock = async (term: string, translation: string, currentlyLocked: boolean) => {
    try {
      const res = await updateGlossaryEntry(settings, {
        jobId,
        term,
        translation,
        locked: !currentlyLocked
      });
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update lock');
    }
  };

  const handleRemove = async (term: string) => {
    try {
      const res = await updateGlossaryEntry(settings, {
        jobId,
        term,
        remove: true
      });
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to remove term');
    }
  };

  const lockedSet = new Set(data?.lockedTerms ?? []);
  const entries = Object.entries(data?.glossary ?? {}).filter(([k, v]) => {
    if (!search.trim()) return true;
    const q = search.toLowerCase();
    return k.toLowerCase().includes(q) || v.toLowerCase().includes(q);
  });

  return (
    <div className="flex flex-col gap-3">
      <div className="glass-card rounded-2xl p-3.5 flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-bold flex items-center gap-1.5">
              <BookOpen className="w-4 h-4 text-sky-500" />
              Session Glossary
            </h2>
            <p className="text-[11px] text-muted">
              Session: <code className="font-mono">{jobId.slice(0, 12)}</code> · v{data?.version ?? 0}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void fetchGlossary()}
            className="glass-btn-secondary min-h-[36px] px-3 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>

        <form onSubmit={(e) => void handleAddTerm(e)} className="grid grid-cols-1 sm:grid-cols-5 gap-2">
          <input
            type="text"
            value={newTerm}
            onChange={(e) => setNewTerm(e.target.value)}
            placeholder="中文术语 (e.g. 通义千问)"
            className="glass-input sm:col-span-2 rounded-xl px-3 py-2.5 text-xs"
          />
          <input
            type="text"
            value={newTranslation}
            onChange={(e) => setNewTranslation(e.target.value)}
            placeholder="Locked English (e.g. Qwen)"
            className="glass-input sm:col-span-2 rounded-xl px-3 py-2.5 text-xs"
          />
          <button
            type="submit"
            disabled={!newTerm.trim() || !newTranslation.trim()}
            className="glass-btn-primary min-h-[38px] px-3 rounded-xl text-xs font-semibold inline-flex items-center justify-center gap-1 disabled:opacity-45 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            Lock
          </button>
        </form>

        <div className="relative">
          <Search className="w-3.5 h-3.5 text-muted absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter terms…"
            className="glass-input w-full rounded-xl pl-8 pr-3 py-2 text-xs"
          />
        </div>

        {error && (
          <div className="rounded-xl p-2.5 text-xs bg-rose-500/15 text-rose-500 border border-rose-500/30">
            {error}
          </div>
        )}
      </div>

      <div className="glass-card rounded-2xl p-3 flex flex-col gap-2 max-h-[340px] overflow-y-auto">
        {entries.length === 0 ? (
          <p className="text-xs text-muted text-center py-6">
            No glossary entries yet. Translate a document or lock custom terms above.
          </p>
        ) : (
          entries.map(([term, translation]) => {
            const isLocked = lockedSet.has(term);
            return (
              <div
                key={term}
                className="glass-input rounded-xl px-3 py-2 flex items-center justify-between gap-2"
              >
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-bold truncate">{term}</div>
                  <div className="text-xs text-muted truncate">{translation}</div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => void handleToggleLock(term, translation, isLocked)}
                    title={isLocked ? 'Unlock term' : 'Lock term'}
                    className={`min-h-[34px] min-w-[34px] rounded-lg inline-flex items-center justify-center cursor-pointer ${
                      isLocked
                        ? 'bg-amber-500/20 text-amber-500 border border-amber-500/30'
                        : 'glass-btn-secondary text-muted'
                    }`}
                  >
                    {isLocked ? <Lock className="w-3.5 h-3.5" /> : <Unlock className="w-3.5 h-3.5" />}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleRemove(term)}
                    title="Delete term"
                    className="glass-btn-secondary min-h-[34px] min-w-[34px] rounded-lg inline-flex items-center justify-center text-rose-500 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
