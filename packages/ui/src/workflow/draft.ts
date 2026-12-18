import { useEffect, useRef, useState } from 'react';
import { errorText, type LaneClient, type LaneDraft, type LaneDraftUpdate } from '@polyforge/contract';
const DEBOUNCE_MS = 350;
type SaveState = 'idle' | 'saving' | 'saved' | 'error';
type Session = { client: LaneClient; id: string; active: boolean; draft?: LaneDraft; revision: number; pending: LaneDraftUpdate;
  timer?: ReturnType<typeof setTimeout>; saving?: Promise<boolean>; hold: boolean; saveError?: string; conflict: boolean };
export function revisionConflict(error: unknown) {
  const value = error as { status?: number; code?: string } | null;
  return value?.status === 409 || value?.code === 'lane-conflict' || value?.code === 'lane-stale'
    || /(?:\b409\b|revision|修订|冲突)/i.test(errorText(error));
}
const merge = (server: LaneDraft, pending: LaneDraftUpdate) => ({ ...server, ...pending }) as LaneDraft;
export function useDraftSession(client: LaneClient, draftId: string) {
  const [draft, setDraft] = useState<LaneDraft>();
  const [load, setLoad] = useState<'loading' | 'ready' | 'error'>('loading');
  const [loadError, setLoadError] = useState('');
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [saveError, setSaveError] = useState('');
  const sessionRef = useRef<Session | undefined>(undefined);
  const reloadRef = useRef<() => void>(() => {});
  function runSave(s: Session): Promise<boolean> {
    if (s.saving) return s.saving;
    const work = (async () => {
      while (Object.keys(s.pending).length) {
        const patch = s.pending; s.pending = {};
        const ifRevision = s.revision;
        if (s.active && sessionRef.current === s) { setSaveState('saving'); setSaveError(''); }
        try {
          const updated = await s.client.writeDraft(s.id, { ...patch, ifRevision });
          s.revision = updated.revision; s.draft = merge(updated, s.pending);
          if (s.active && sessionRef.current === s) {
            setDraft(s.draft);
            if (!Object.keys(s.pending).length) { setSaveState('saved'); setSaveError(''); }
          }
        } catch (error) {
          s.pending = { ...patch, ...s.pending };
          let message = errorText(error);
          if (revisionConflict(error)) {
            s.conflict = true;
            try { const latest = await s.client.readDraft(s.id); s.revision = latest.revision;
              message = `草稿已在其他窗口更新为修订 ${latest.revision}；本地内容保留未覆盖，请确认后重试保存。`; }
            catch { message = `草稿修订冲突（${errorText(error)}）；本地内容保留未覆盖，请重试。`; }
          }
          s.saveError = message;
          if (s.active && sessionRef.current === s) { setSaveState('error'); setSaveError(message); }
          return false;
        }
      }
      return true;
    })();
    const promise = work.finally(() => { if (s.saving === promise) s.saving = undefined; });
    s.saving = promise;
    return promise;
  }
  async function flush(target = sessionRef.current): Promise<boolean> {
    if (!target) return true;
    if (target.timer) { clearTimeout(target.timer); target.timer = undefined; }
    if (target.saving && !(await target.saving)) return false;
    if (target.conflict) return false;
    return Object.keys(target.pending).length ? runSave(target) : true;
  }
  function schedule(s: Session) {
    if (s.timer) clearTimeout(s.timer);
    s.timer = setTimeout(() => { s.timer = undefined; if (Object.keys(s.pending).length && !s.conflict && !s.hold) void runSave(s); }, DEBOUNCE_MS);
  }
  function change(patch: LaneDraftUpdate | ((current: LaneDraft) => LaneDraftUpdate)) {
    const s = sessionRef.current;
    if (!s?.draft || !s.active) return;
    const next = typeof patch === 'function' ? patch(s.draft) : patch;
    if (!Object.keys(next).length) return;
    s.pending = { ...s.pending, ...next }; s.draft = { ...s.draft, ...next } as LaneDraft;
    setDraft(s.draft);
    if (s.conflict) return;
    if (s.saveError) { s.saveError = undefined; setSaveError(''); }
    setSaveState('idle');
    if (!s.hold) schedule(s);
  }
  function hold(value: boolean) {
    const s = sessionRef.current;
    if (!s) return;
    s.hold = value;
    if (s.timer) { clearTimeout(s.timer); s.timer = undefined; }
    if (!value && !s.conflict && Object.keys(s.pending).length) schedule(s);
  }
  function adopt(server: LaneDraft) {
    const s = sessionRef.current;
    if (!s) return;
    s.revision = server.revision; s.draft = merge(server, s.pending);
    if (s.active) setDraft(s.draft);
    if (s.conflict) return;
    if (s.saveError) { s.saveError = undefined; setSaveError(''); }
    if (Object.keys(s.pending).length) { if (!s.hold) schedule(s); }
    else if (s.active) { setSaveState('saved'); setSaveError(''); }
  }
  async function retrySave() {
    const s = sessionRef.current;
    if (!s) return false;
    s.conflict = false; s.saveError = undefined;
    if (s.active) { setSaveError(''); setSaveState('idle'); }
    return flush(s);
  }
  function pause() {
    const s = sessionRef.current;
    if (!s) return Promise.resolve();
    if (s.timer) { clearTimeout(s.timer); s.timer = undefined; }
    s.hold = true;
    return s.saving ? s.saving.then(() => undefined) : Promise.resolve();
  }
  useEffect(() => {
    const s: Session = { client, id: draftId, active: true, revision: 0, pending: {}, hold: false, conflict: false };
    sessionRef.current = s;
    setDraft(undefined); setLoad('loading'); setLoadError(''); setSaveState('idle'); setSaveError('');
    let cancelled = false;
    const start = () => {
      setLoad('loading'); setLoadError('');
      client.readDraft(draftId).then(result => {
        if (cancelled) return;
        s.draft = result; s.revision = result.revision; setDraft(result); setLoad('ready');
      }, error => { if (cancelled) return; setLoadError(errorText(error)); setLoad('error'); });
    };
    reloadRef.current = start; start();
    return () => {
      cancelled = true; s.active = false;
      if (s.timer) { clearTimeout(s.timer); s.timer = undefined; }
      if (Object.keys(s.pending).length && !s.conflict) void runSave(s);
      if (sessionRef.current === s) sessionRef.current = undefined;
    };
  }, [client, draftId]);
  return {
    draft, load, loadError, retryLoad: () => reloadRef.current(), saveState, saveError, change, flush: () => flush(),
    adopt, hold, retrySave, pause, snapshot: () => sessionRef.current?.draft,
    dirty: () => { const s = sessionRef.current; return !!s && (Object.keys(s.pending).length > 0 || !!s.saving); },
  };
}
