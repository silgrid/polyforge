import { useEffect, useRef, useState } from 'react';
import { errorText, type LaneClient, type LaneDraft, type LaneDraftUpdate } from '@polyforge/contract';
const DEBOUNCE_MS = 350;
type SaveState = 'idle' | 'saving' | 'saved' | 'error';
type Session = { client: LaneClient; id: string; active: boolean; draft?: LaneDraft; revision: number; pending: LaneDraftUpdate;
  timer?: ReturnType<typeof setTimeout>; saving?: Promise<boolean>; hold: boolean; saveError?: string; conflict: boolean; conflictLatest?: LaneDraft; conflictError?: string };
const CONTENT_KEYS = ['name', 'summary', 'header', 'body', 'files'] as const; export const contentKey = (draft: Pick<LaneDraft, 'name' | 'summary' | 'header' | 'body' | 'files'>) => JSON.stringify([draft.name, draft.summary, draft.header, draft.body, draft.files]);
export function nameConflict(error: unknown) {
  const value = error as { status?: number; code?: string } | null, text = errorText(error);
  if (value?.code === 'lane-name-conflict') return true;
  if (value?.code) return false;
  return /名称|同名|已存在|已安装/.test(text) && !/revision|修订/i.test(text);
}
export function revisionConflict(error: unknown) {
  const value = error as { status?: number; code?: string } | null;
  if (nameConflict(error)) return false;
  if (value?.code) return value.code === 'lane-conflict' || value.code === 'lane-stale';
  return value?.status === 409 || /(?:\b409\b|revision|修订)/i.test(errorText(error));
}
const merge = (server: LaneDraft, pending: LaneDraftUpdate) => ({ ...server, ...pending }) as LaneDraft;
export function useDraftSession(client: LaneClient, draftId: string) {
  const [draft, setDraft] = useState<LaneDraft>();
  const [load, setLoad] = useState<'loading' | 'ready' | 'error'>('loading');
  const [loadError, setLoadError] = useState('');
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [saveError, setSaveError] = useState('');
  const [nameError, setNameError] = useState('');
  const [conflictLatest, setConflictLatest] = useState<LaneDraft>();
  const [conflictOpen, setConflictOpen] = useState(false);
  const [conflictError, setConflictError] = useState('');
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
            if (!Object.keys(s.pending).length) { setSaveState('saved'); setSaveError(''); setNameError(''); }
          }
        } catch (error) {
          s.pending = { ...patch, ...s.pending }; let failure: unknown = error;
          if (nameConflict(error)) {
            const failedName = patch.name, rest = { ...s.pending } as Record<string, unknown>; delete rest.name;
            let local = s.draft;
            if (Object.keys(rest).length) try {
              const updated = await s.client.writeDraft(s.id, { ...(rest as LaneDraftUpdate), ifRevision });
              s.revision = updated.revision; const remaining: Record<string, unknown> = {};
              for (const [key, value] of Object.entries(s.pending)) { if (key in rest && JSON.stringify(rest[key]) === JSON.stringify(value)) continue; remaining[key] = value; }
              s.pending = remaining as LaneDraftUpdate; local = merge(updated, s.pending); if (local?.name) local.header = { ...local.header, lane: local.name }; s.draft = local;
            } catch (next) { failure = next; local = undefined; }
            if (local && failure === error) {
              const changed = local.name !== failedName && !!local.name && /^[a-z][a-z0-9-]*$/.test(local.name);
              if (changed) { s.saveError = undefined; if (s.active && sessionRef.current === s) { setDraft(local); setNameError(''); setSaveError(''); setSaveState('idle'); } schedule(s); }
              else { s.saveError = errorText(error); if (s.active && sessionRef.current === s) { setDraft(local); setNameError(errorText(error)); setSaveState('error'); setSaveError(errorText(error)); } }
              return false;
            }
          }
          let message = errorText(failure);
          if (nameConflict(failure)) { s.saveError = message; if (s.active && sessionRef.current === s) { setNameError(message); setSaveState('error'); setSaveError(message); } return false; }
          if (revisionConflict(failure)) {
            s.conflict = true; s.conflictError = undefined; s.conflictLatest = undefined; if (s.active && sessionRef.current === s) { setConflictOpen(true); setConflictError(''); }
            try {
              const latest = await s.client.readDraft(s.id); s.conflictLatest = latest;
              message = `草稿已在其他窗口更新（最新修订 ${latest.revision}），本地修改尚未保存。请选择载入最新草稿，或用本地修改覆盖最新。`;
              if (s.active && sessionRef.current === s) { setConflictLatest(latest); setConflictError(''); }
            } catch (readError) { s.conflictError = errorText(readError); message = `草稿修订冲突，读取最新草稿失败：${s.conflictError}；本地修改保留未覆盖，请重试读取最新草稿。`; if (s.active && sessionRef.current === s) setConflictError(s.conflictError); }
          }
          s.saveError = message; if (s.active && sessionRef.current === s) { setSaveState('error'); setSaveError(message); }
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
    if ('name' in next) setNameError('');
    if (s.conflict) return;
    if ('name' in next) { s.saveError = undefined; setSaveError(''); }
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
  async function retrySave() { const s = sessionRef.current; if (!s || s.conflict) return false; s.saveError = undefined; if (s.active) { setNameError(''); setSaveError(''); setSaveState('idle'); } return flush(s); }
  async function retryConflict() {
    const s = sessionRef.current; if (!s?.conflict) return false;
    try { const latest = await s.client.readDraft(s.id); s.conflictLatest = latest; s.conflictError = undefined;
      const message = `草稿已在其他窗口更新（最新修订 ${latest.revision}），本地修改尚未保存。请选择载入最新草稿，或用本地修改覆盖最新。`; s.saveError = message;
      if (s.active && sessionRef.current === s) { setConflictLatest(latest); setConflictError(''); setSaveError(message); setSaveState('error'); } return true;
    } catch (error) { const text = errorText(error), message = `草稿修订冲突，读取最新草稿失败：${text}；本地修改保留未覆盖，请重试读取最新草稿。`; s.saveError = message; s.conflictError = text; if (s.active && sessionRef.current === s) { setConflictError(text); setSaveError(message); setSaveState('error'); } return false; }
  }
  function adoptChat(server: LaneDraft, requestKey: string) {
    const s = sessionRef.current; if (!s) return true;
    const remoteChanged = contentKey(server) !== requestKey, localChanged = !!s.draft && contentKey(s.draft) !== requestKey;
    if (remoteChanged && localChanged && s.draft) {
      const local = s.draft, merged = { ...local, conversation: server.conversation, input: 'input' in s.pending ? local.input : server.input };
      s.draft = merged; s.conflict = true; s.conflictLatest = server; s.conflictError = undefined;
      const message = `AI 回复期间草稿内容已在其他窗口更新（最新修订 ${server.revision}），本地修改尚未保存。请选择载入最新草稿，或用本地修改覆盖最新。`; s.saveError = message;
      if (s.active && sessionRef.current === s) { setDraft(merged); setConflictOpen(true); setConflictLatest(server); setConflictError(''); setSaveError(message); setSaveState('error'); } return false;
    }
    if (remoteChanged) for (const key of CONTENT_KEYS) delete s.pending[key]; adopt(server); return true;
  }
  function loadLatest() {
    const s = sessionRef.current, latest = s?.conflictLatest; if (!s || !latest) return;
    s.conflict = false; s.conflictLatest = undefined; s.conflictError = undefined; s.pending = {}; s.revision = latest.revision; s.draft = latest; s.saveError = undefined;
    if (s.active && sessionRef.current === s) { setDraft(latest); setConflictOpen(false); setConflictLatest(undefined); setConflictError(''); setSaveError(''); setNameError(''); setSaveState('saved'); }
  }
  async function overwriteLatest() {
    const s = sessionRef.current, latest = s?.conflictLatest; if (!s || !latest || !s.draft) return false;
    const local = s.draft; s.conflict = false; s.conflictLatest = undefined; s.conflictError = undefined; s.revision = latest.revision; s.saveError = undefined;
    s.pending = { name: local.name, summary: local.summary, header: local.header, body: local.body, files: local.files, conversation: local.conversation, input: local.input };
    if (s.active && sessionRef.current === s) { setConflictOpen(false); setConflictLatest(undefined); setConflictError(''); setSaveError(''); setNameError(''); setSaveState('idle'); }
    return runSave(s);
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
    setDraft(undefined); setLoad('loading'); setLoadError(''); setSaveState('idle'); setSaveError(''); setNameError(''); setConflictLatest(undefined); setConflictOpen(false); setConflictError('');
    let cancelled = false;
    const start = () => {
      setLoad('loading'); setLoadError('');
      client.readDraft(draftId).then(result => {
        if (cancelled) return;
        s.draft = result; s.revision = result.revision; setDraft(result); setLoad('ready');
      }, error => { if (cancelled) return; setLoadError(errorText(error)); setLoad('error'); });
    };
    reloadRef.current = start; start();
    const guard = (event: BeforeUnloadEvent) => { const current = sessionRef.current; if (!current || (!Object.keys(current.pending).length && !current.saving && !current.conflict && !current.saveError)) return; event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', guard);
    return () => {
      window.removeEventListener('beforeunload', guard); cancelled = true; s.active = false;
      if (s.timer) { clearTimeout(s.timer); s.timer = undefined; }
      if (Object.keys(s.pending).length && !s.conflict) void runSave(s);
      if (sessionRef.current === s) sessionRef.current = undefined;
    };
  }, [client, draftId]);
  return {
    draft, load, loadError, retryLoad: () => reloadRef.current(), saveState, saveError, nameError, conflict: conflictOpen ? { latest: conflictLatest, latestError: conflictError || undefined } : undefined,
    change, flush: () => flush(), adopt, adoptChat, hold, retrySave, retryConflict, loadLatest, overwriteLatest, pause, snapshot: () => sessionRef.current?.draft,
    dirty: () => { const s = sessionRef.current; return !!s && (Object.keys(s.pending).length > 0 || !!s.saving); },
  };
}
