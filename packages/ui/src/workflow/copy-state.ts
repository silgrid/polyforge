import { useEffect, useRef, useState } from 'react';
import {
  LANE_TRIAL_FILE, TICKET_LANE_FIELDS, errorText,
  type LaneClient, type LaneCopyView, type LaneFiles, type LaneHeader, type LaneRead, type ShareOrigin,
} from '@polyforge/contract';
import { formatLane, parseCopyHeader, parseHeader, splitLane } from '@polyforge/workflow/model';
import { failedText, shareOverwriteNote } from '../kit/browser/index.ts';
import type { DraftEditing, DraftSaveDecision, DraftSaveOptions, SaveChoice } from '../kit/components/index.ts';
import { HttpError } from '../kit/requests/index.ts';
import { laneBodyText, laneVersionName, pendingSave, runningConflict } from './model.ts';
import { useTrial } from './trial.tsx';

const SAVE_DELAY_MS = 500;

export function headerOf(md: string): LaneHeader | null {
  try { return parseCopyHeader(md, undefined, TICKET_LANE_FIELDS); } catch { return null; }
}

function parseLaneHeader(md: string): LaneHeader {
  try { return parseHeader(md, undefined, TICKET_LANE_FIELDS); }
  catch (caught) { throw new Error(`无法保存：${errorText(caught)}`); }
}

export function replaceBody(md: string, body: string): string {
  const old = splitLane(md).body;
  return md.slice(0, md.length - old.length) + body;
}

function sameNonTrial(a: LaneFiles, b: LaneFiles): boolean {
  const keysA = Object.keys(a).filter(path => path !== LANE_TRIAL_FILE);
  const keysB = Object.keys(b).filter(path => path !== LANE_TRIAL_FILE);
  return keysA.length === keysB.length && keysA.every(path => a[path] === b[path]);
}

const laneConflict = (caught: unknown) =>
  caught instanceof HttpError && caught.status === 409 && caught.payload.code === 'lane-conflict' && !runningConflict(caught);

const laneBroken = (caught: unknown) =>
  caught instanceof HttpError && caught.payload.code === 'lane-invalid';

async function buildSaveChoice(
  client: LaneClient,
  current: LaneCopyView,
  local: LaneFiles,
  origin?: ShareOrigin,
): Promise<SaveChoice | 'direct'> {
  parseLaneHeader(local['LANE.md'] ?? '');
  const formal = current.lastSavedName;
  const read = formal
    ? await client.read(formal).catch(caught => {
      if (laneBroken(caught)) return undefined;
      throw caught;
    })
    : undefined;
  const hasLocalVersion = Boolean(current.began || (!current.builtin && !origin));
  const onlyTrial = Boolean(read && hasLocalVersion && sameNonTrial(read.files, local));
  if (!formal || !read || onlyTrial) return 'direct';
  const hasBase = Boolean(current.builtin || origin);
  const next = laneVersionName(hasBase, current.nextVersion);
  const overwrite = current.canOverwrite && current.began ? laneVersionName(hasBase, current.began) : undefined;
  const currentShared = !current.canOverwrite && current.began
    ? await client.versions(formal).then(
      rows => Boolean(rows.find(row => row.label === current.began)?.shared?.length),
      () => false,
    )
    : false;
  const note = !current.canOverwrite
    ? shareOverwriteNote({ builtin: current.builtin, origin, hasCurrent: Boolean(current.began), currentShared })
    : undefined;
  return { next, ...(overwrite && { overwrite }), ...(note && { note }) };
}

export type WorkflowCopyOptions = {
  client?: LaneClient;
  copyId: string;
  busy: boolean;
  origin?: ShareOrigin;
  onDirty?: (dirty: boolean) => void;
  onRunning?: () => void;
  onSaved?: (read: LaneRead) => void;
  onDiscarded?: (error?: string) => void;
  onBack?: () => void;
  onRestart?: (nextCopyId: string) => void;
};

export type WorkflowCopyState = ReturnType<typeof useWorkflowCopy>;

type CopyBag = {
  alive: boolean;
  copy?: LaneCopyView;
  files: LaneFiles;
  busy: boolean;
  conflict: boolean;
  resolving: boolean;
  headerDraft: LaneHeader | null;
  pending: Map<string, string>;
  timer?: ReturnType<typeof setTimeout>;
  flushing: Promise<void> | null;
  onDirty?: (dirty: boolean) => void;
};

function createCopyBag(busy: boolean, onDirty?: (dirty: boolean) => void): CopyBag {
  return {
    alive: true, files: {}, busy, conflict: false, resolving: false,
    headerDraft: null, pending: new Map(), flushing: null, onDirty,
  };
}

function buildDraftMeta(copy: LaneCopyView | undefined, files: LaneFiles, headerDraft: LaneHeader | null) {
  const invalidHeader = Boolean(copy && copy.header === null && !headerDraft);
  const laneMd = files['LANE.md'] ?? '';
  const header = headerOf(laneMd) ?? headerDraft ?? copy?.header ?? null;
  const steps = header?.steps ?? [];
  const noSteps = Boolean(copy && !invalidHeader && !steps.length);
  return { invalidHeader, header, steps, noSteps };
}

function useCopyLoader(options: {
  client?: LaneClient;
  copyId: string;
  reloadTick: number;
  bag: CopyBag;
  resetLoad: () => void;
  setCopy: (view: LaneCopyView) => void;
  setFiles: (files: LaneFiles) => void;
}) {
  const { client, copyId, reloadTick, bag, resetLoad, setCopy, setFiles } = options;
  const [load, setLoad] = useState<{ loading: boolean; error: string }>({ loading: Boolean(client), error: '' });
  useEffect(() => {
    if (!client) {
      setLoad({ loading: false, error: '' });
      return;
    }
    let activeLoad = true;
    setLoad({ loading: true, error: '' });
    resetLoad();
    client.readCopy(copyId).then(view => {
      if (!activeLoad) return;
      bag.copy = view;
      bag.files = view.files;
      bag.headerDraft = view.header;
      setCopy(view);
      setFiles(view.files);
      setLoad({ loading: false, error: '' });
    }, caught => {
      if (activeLoad) setLoad({ loading: false, error: errorText(caught) });
    });
    return () => { activeLoad = false; };
  }, [client, copyId, reloadTick]);
  return load;
}

export function useWorkflowCopy({
  client, copyId, busy, origin, onDirty, onRunning, onSaved, onDiscarded, onBack, onRestart,
}: WorkflowCopyOptions) {
  const [copy, setCopy] = useState<LaneCopyView>();
  const [files, setFiles] = useState<LaneFiles>({});
  const [error, setError] = useState('');
  const [conflict, setConflictState] = useState('');
  const [resolving, setResolving] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const refs = useRef<CopyBag>(undefined);
  refs.current ??= createCopyBag(busy, onDirty);
  const bag = refs.current;
  bag.busy = busy;
  bag.files = files;
  bag.onDirty = onDirty;

  const dirty = Boolean(copy && (copy.hash !== copy.baseHash || bag.pending.size > 0));
  const trial = useTrial(bag.pending.size ? undefined : copy?.hash);

  function setConflict(value: string) {
    bag.conflict = Boolean(value);
    setConflictState(value);
  }

  function clearTimer() {
    if (bag.timer === undefined) return;
    clearTimeout(bag.timer);
    bag.timer = undefined;
  }

  function resetLoad() {
    clearTimer();
    bag.pending.clear();
    setConflict('');
  }

  useEffect(() => {
    bag.alive = true;
    return () => {
      clearTimer();
      if (bag.pending.size) void doFlush(false);
      bag.onDirty?.(false);
      bag.alive = false;
    };
  }, []);

  useEffect(() => { bag.onDirty?.(dirty); }, [dirty]);
  const load = useCopyLoader({ client, copyId, reloadTick, bag, resetLoad, setCopy, setFiles });

  async function doFlush(omitIfHash: boolean) {
    if (!client) return;
    if (bag.flushing) return bag.flushing;
    const run = (async () => {
      while (bag.pending.size) {
        if ((bag.busy || bag.conflict) && !omitIfHash) return;
        const first = bag.pending.entries().next().value as [string, string] | undefined;
        if (!first) return;
        const [path, content] = first;
        const ifHash = omitIfHash ? undefined : bag.copy?.hash;
        if (!omitIfHash && !ifHash) {
          setError('副本内容标识缺失，请重新载入。');
          return;
        }
        try {
          const next = await client.writeCopy(copyId, { path, content, ...(ifHash ? { ifHash } : {}) });
          if (bag.pending.get(path) === content) bag.pending.delete(path);
          bag.copy = next;
          if (!bag.alive) continue;
          setCopy(next);
          setFiles(() => {
            const merged = { ...next.files };
            for (const [pendingPath, pendingContent] of bag.pending) merged[pendingPath] = pendingContent;
            return merged;
          });
          setError('');
        } catch (caught) {
          if (!bag.alive) return;
          if (runningConflict(caught)) {
            setError('');
            if (!bag.busy) {
              onRunning?.();
              scheduleFlush();
            }
            return;
          }
          if (laneConflict(caught)) setConflict(errorText(caught));
          else setError(errorText(caught));
          return;
        }
      }
    })().finally(() => { if (bag.flushing === run) bag.flushing = null; });
    bag.flushing = run;
    return run;
  }

  function scheduleFlush() {
    clearTimer();
    bag.timer = setTimeout(() => {
      bag.timer = undefined;
      void doFlush(false);
    }, SAVE_DELAY_MS);
  }

  function edit(path: string, content: string) {
    if (busy || bag.conflict) return;
    setFiles(previous => ({ ...previous, [path]: content }));
    bag.files = { ...bag.files, [path]: content };
    bag.pending.set(path, content);
    setError('');
    scheduleFlush();
  }

  function editHeader(field: 'lane' | 'summary', value: string) {
    const laneMd = bag.files['LANE.md'] ?? '';
    const base = headerOf(laneMd) ?? bag.headerDraft ?? bag.copy?.header;
    if (!base) return;
    bag.headerDraft = { ...base, [field]: value };
    edit('LANE.md', formatLane(bag.headerDraft, laneBodyText(laneMd)));
  }

  function applyCopy(view: LaneCopyView) {
    bag.copy = view;
    bag.files = view.files;
    bag.headerDraft = view.header;
    setCopy(view);
    setFiles(view.files);
  }

  async function reloadLatest() {
    if (!client || bag.resolving) return;
    if (!bag.copy) {
      setReloadTick(value => value + 1);
      return;
    }
    bag.resolving = true;
    setResolving(true);
    setError('');
    try {
      const view = await client.readCopy(copyId);
      if (!bag.alive) return;
      resetLoad();
      applyCopy(view);
    } catch (caught) {
      if (bag.alive) setError(errorText(caught));
    } finally {
      bag.resolving = false;
      if (bag.alive) setResolving(false);
    }
  }

  function reload() {
    if (!bag.copy) return;
    if (bag.pending.size) {
      if (!bag.busy) void doFlush(false);
    } else {
      setReloadTick(value => value + 1);
    }
  }

  async function overwriteConflict() {
    if (busy || bag.resolving) return;
    bag.resolving = true;
    setResolving(true);
    clearTimer();
    setError('');
    try {
      await doFlush(true);
      if (!bag.alive || bag.pending.size) return;
      setConflict('');
      setError('');
    } finally {
      bag.resolving = false;
      if (bag.alive) setResolving(false);
    }
  }

  async function written(before: string): Promise<boolean> {
    clearTimer();
    await doFlush(false);
    if (!bag.conflict && bag.pending.size) {
      setError(`还有改动尚未写入副本，请等待写入完成或会话回复结束后再${before}。`);
    }
    return !bag.conflict && !bag.pending.size;
  }

  async function startTrial() {
    if (!client) return;
    setError('');
    const hash = await written('试跑') && bag.copy?.hash;
    if (hash) trial.start(hash, () => client.trialCopy(copyId));
  }

  async function saveChoice(): Promise<DraftSaveDecision> {
    if (!client) return 'stop';
    setError('');
    const shownHash = bag.copy?.hash;
    const current = await client.readCopy(copyId);
    if (!bag.alive) return 'stop';
    if (shownHash && current.hash !== shownHash) {
      setConflict(`workflow copy ${copyId} changed since it was read`);
      return 'stop';
    }
    if (current.moved) {
      applyCopy(current);
      return 'stop';
    }
    bag.copy = current;
    setCopy(current);
    const untouched = Boolean(
      current.lastSavedName && current.hash === current.baseHash && !bag.pending.size && current.header !== null,
    );
    if (untouched) {
      onBack?.();
      return 'stop';
    }
    return buildSaveChoice(client, current, bag.files, origin);
  }

  async function save(options?: DraftSaveOptions) {
    if (!client || !bag.copy) return;
    setError('');
    parseLaneHeader(bag.files['LANE.md'] ?? '');
    const beforeHash = bag.copy.hash;
    const saveOptions = {
      ...(options?.overwrite ? { overwrite: true } : {}),
      ...(beforeHash ? { ifHash: beforeHash } : {}),
    };
    try {
      const read = await client.saveCopy(bag.copy.id, saveOptions);
      if (bag.alive) onSaved?.(read);
    } catch (caught) {
      if (laneConflict(caught)) {
        const fresh = await client.readCopy(copyId).catch(() => undefined);
        if (!bag.alive) return;
        if (fresh && beforeHash && fresh.hash !== beforeHash) {
          setConflict(errorText(caught));
          return;
        }
        if (fresh?.moved && !options?.anyway) {
          applyCopy(fresh);
          return;
        }
      }
      const message = failedText('保存失败', caught);
      if (pendingSave(caught)) throw new Error(`${message}。存在待完成保存，请先重新保存或处理冲突。`);
      throw new Error(message);
    }
  }

  async function restart() {
    const current = bag.copy;
    if (!client || !current?.lastSavedName || busy) return;
    clearTimer();
    bag.pending.clear();
    await bag.flushing;
    try { await client.discardCopy(current.id); }
    catch (caught) { throw new Error(failedText('重新编辑失败', caught)); }
    try {
      const reopened = await client.openCopy({ kind: 'edit', name: current.lastSavedName, source: current.lastSavedName });
      if (!bag.alive) return;
      if (reopened.id !== current.id && onRestart) onRestart(reopened.id);
      else await reloadLatest();
    } catch (caught) {
      if (bag.alive) onDiscarded?.(failedText('重新编辑失败', caught));
    }
  }

  async function discard() {
    if (!client || !bag.copy) return;
    try {
      await client.discardCopy(bag.copy.id);
      if (!bag.alive) return;
      clearTimer();
      bag.pending.clear();
      onDiscarded?.();
    } catch (caught) {
      const message = failedText('放弃失败', caught);
      if (pendingSave(caught)) throw new Error(`${message}。该副本有待完成的保存，请先重新保存或删除工作流。`);
      throw new Error(message);
    }
  }

  const editing: DraftEditing = {
    unsaved: bag.pending.size > 0,
    flush: () => {
      if (bag.conflict) return Promise.resolve(false);
      if (!bag.pending.size) return Promise.resolve(true);
      return bag.busy ? Promise.resolve(false) : written('保存');
    },
    writesDone: async () => {
      clearTimer();
      bag.pending.clear();
      await bag.flushing;
    },
  };
  const meta = buildDraftMeta(copy, files, bag.headerDraft);

  return {
    copy, files, loading: load.loading, loadError: load.error, error, conflict, resolving, dirty,
    ...meta, trial, editing,
    edit, editHeader, reload, reloadLatest, overwriteConflict, startTrial, saveChoice, save, restart, discard,
  };
}
