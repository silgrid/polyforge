import { useEffect, useId, useRef, useState } from 'react';
import type { ChangeEvent, ReactNode } from 'react';
import { LANE_AGENT_FILE, LANE_TRIAL_FILE, TICKET_LANE_FIELDS, errorText, type LaneClient, type LaneCopyView, type LaneFiles, type LaneHeader, type LaneRead, type LaneTrial, type ShareOrigin } from '@polyforge/contract';
import { formatLane, parseCopyHeader, parseHeader, splitLane } from '@polyforge/workflow/model';
import { Button, Dialog, ErrorDetail, Field, SafeSessionMarkdown, SaveMenu, type SaveChoice } from '../kit/components/index.ts';
import { shareOverwriteNote } from '../kit/browser/index.ts';
import { failedText } from '../kit/host-login.ts';
import { HttpError } from '../kit/requests/index.ts';
import { LaneGraph } from './graph.tsx';
import {
  briefFiles, diffContent, isTicketLane, laneBodyText, laneVersionName, pendingSave, runningConflict,
  type ContentDiff,
} from './model.ts';
import { TrialResult, useTrial } from './trial.tsx';

const SAVE_DELAY_MS = 500;

function headerOf(md: string): LaneHeader | null {
  try { return parseCopyHeader(md, undefined, TICKET_LANE_FIELDS); } catch { return null; }
}
function replaceBody(md: string, body: string) {
  const old = splitLane(md).body;
  return md.slice(0, md.length - old.length) + body;
}
function sameNonTrial(a: LaneFiles, b: LaneFiles) {
  const keysA = Object.keys(a).filter(path => path !== LANE_TRIAL_FILE);
  const keysB = Object.keys(b).filter(path => path !== LANE_TRIAL_FILE);
  return keysA.length === keysB.length && keysA.every(path => a[path] === b[path]);
}
const laneConflict = (caught: unknown) => caught instanceof HttpError && caught.status === 409 && caught.payload.code === 'lane-conflict' && !runningConflict(caught);
const laneBroken = (caught: unknown) => caught instanceof HttpError && caught.payload.code === 'lane-invalid';

type PreparedSave = { name: string; formal: boolean; diff?: string[]; overwriteLabel?: string; nextLabel?: string };
type SaveInfo = PreparedSave & { overwrite: boolean; version?: string };

function savePrompt(info: SaveInfo) {
  const action = info.version ? (info.overwrite ? `覆盖 ${info.version}。` : `存成新版本 ${info.version}。`) : '';
  if (info.diff) return `${action}保存前确认副本相对正式版本的差异：`;
  if (info.formal) return `${action}正式版本现在打不开，没法列出差异；保存后换成这一份。`;
  return '新建工作流：当前还没有正式版本，保存后将创建新版本。';
}

export function WorkflowCopyEditor({ client, copyId, busy, origin, onDirty, onRunning, onSaved, onDiscarded, onBack, onRestart, onAskTrial, renderOwn }: {
  client: LaneClient; copyId: string; busy: boolean; origin?: ShareOrigin;
  onDirty?: (dirty: boolean) => void; onRunning?: () => void;
  onSaved?: (read: LaneRead) => void; onDiscarded?: (error?: string) => void; onBack?: () => void; onRestart?: (nextCopyId: string) => void;
  onAskTrial?: (trial: LaneTrial) => void;
  renderOwn?: (files: LaneFiles, edit: (path: string, content: string) => void, locked: boolean, ticket: boolean) => ReactNode;
}) {
  const [copy, setCopy] = useState<LaneCopyView>();
  const [files, setFiles] = useState<LaneFiles>({});
  const [active, setActive] = useState('LANE.md');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [conflict, setConflictState] = useState('');
  const [saving, setSaving] = useState(false);
  const [restartOpen, setRestartOpen] = useState(false);
  const [restartError, setRestartError] = useState('');
  const [restarting, setRestarting] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveInfo, setSaveInfo] = useState<SaveInfo>();
  const [saveError, setSaveError] = useState(''); const [savePending, setSavePending] = useState(false);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [discardError, setDiscardError] = useState(''); const [discardPending, setDiscardPending] = useState(false);
  const [discardBusy, setDiscardBusy] = useState(false);
  const saveNote = useId();
  const alive = useRef(true);
  const copyRef = useRef<LaneCopyView | undefined>(undefined);
  const filesRef = useRef<LaneFiles>({});
  const busyRef = useRef(busy);
  const conflictRef = useRef(false);
  const headerDraft = useRef<LaneHeader | null>(null);
  const preparedRef = useRef<PreparedSave | undefined>(undefined);
  const pendingRef = useRef(new Map<string, string>());
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flushingRef = useRef<Promise<void> | null>(null);
  const prevBusy = useRef(busy);
  const onDirtyRef = useRef(onDirty);
  busyRef.current = busy;
  filesRef.current = files;
  onDirtyRef.current = onDirty;
  const dirty = Boolean(copy && (copy.hash !== copy.baseHash || pendingRef.current.size > 0));
  const trial = useTrial(pendingRef.current.size ? undefined : copy?.hash);

  function setConflict(value: string) { conflictRef.current = Boolean(value); setConflictState(value); }
  function clearTimer() { if (timerRef.current !== undefined) { clearTimeout(timerRef.current); timerRef.current = undefined; } }

  useEffect(() => {
    alive.current = true;
    return () => { clearTimer(); if (pendingRef.current.size) void doFlush(false); onDirtyRef.current?.(false); alive.current = false; };
  }, []);

  useEffect(() => { onDirtyRef.current?.(dirty); }, [dirty]);

  useEffect(() => {
    let activeLoad = true;
    setLoading(true); setLoadError('');
    clearTimer(); pendingRef.current.clear(); setConflict('');
    client.readCopy(copyId).then(view => {
      if (!activeLoad) return;
      copyRef.current = view; filesRef.current = view.files; headerDraft.current = view.header;
      setCopy(view); setFiles(view.files);
      setActive(previous => previous in view.files ? previous : 'LANE.md');
      setLoading(false);
    }, caught => {
      if (!activeLoad) return;
      setLoadError(errorText(caught)); setLoading(false);
    });
    return () => { activeLoad = false; };
  }, [client, copyId, reloadTick]);

  useEffect(() => {
    if (prevBusy.current && !busy) pendingRef.current.size ? void doFlush(false) : setReloadTick(value => value + 1);
    prevBusy.current = busy;
  }, [busy]);

  async function doFlush(omitIfHash: boolean) {
    if (flushingRef.current) return flushingRef.current;
    const run = (async () => {
      while (pendingRef.current.size) {
        if (busyRef.current && !omitIfHash) return;
        if (conflictRef.current && !omitIfHash) return;
        const first = pendingRef.current.entries().next().value as [string, string] | undefined;
        if (!first) return;
        const [path, content] = first;
        const current = copyRef.current;
        const ifHash = omitIfHash ? undefined : current?.hash;
        if (!omitIfHash && !ifHash) { setError('副本内容标识缺失，请重新载入。'); return; }
        try {
          const next = await client.writeCopy(copyId, { path, content, ...(ifHash ? { ifHash } : {}) });
          if (pendingRef.current.get(path) === content) pendingRef.current.delete(path);
          copyRef.current = next;
          if (!alive.current) continue;
          setCopy(next);
          setFiles(previous => {
            const merged = { ...next.files };
            for (const [pendingPath, pendingContent] of pendingRef.current) merged[pendingPath] = pendingContent;
            return merged;
          });
          setError('');
        } catch (caught) {
          if (!alive.current) return;
          const text = errorText(caught);
          if (runningConflict(caught)) {
            setError('');
            if (!busyRef.current) { onRunning?.(); scheduleFlush(); }
            return;
          }
          if (laneConflict(caught)) setConflict(text); else setError(text);
          return;
        }
      }
    })().finally(() => { if (flushingRef.current === run) flushingRef.current = null; });
    flushingRef.current = run;
    return run;
  }

  function scheduleFlush() {
    clearTimer();
    timerRef.current = setTimeout(() => { timerRef.current = undefined; void doFlush(false); }, SAVE_DELAY_MS);
  }

  function edit(path: string, content: string) {
    if (busy || conflictRef.current) return;
    setFiles(previous => ({ ...previous, [path]: content }));
    filesRef.current = { ...filesRef.current, [path]: content };
    pendingRef.current.set(path, content);
    setError('');
    scheduleFlush();
  }

  function reloadLatest() {
    clearTimer(); pendingRef.current.clear(); setConflict(''); setError(''); setReloadTick(value => value + 1);
  }

  async function overwrite() {
    if (busy) return;
    clearTimer();
    setConflict('');
    await doFlush(true);
    if (!conflictRef.current) setError('');
  }

  async function written(before: string) {
    clearTimer();
    await doFlush(false);
    if (!conflictRef.current && pendingRef.current.size) setError(`还有改动尚未写入副本，请等待写入完成或会话回复结束后再${before}。`);
    return !conflictRef.current && !pendingRef.current.size;
  }

  async function startTrial() {
    setError('');
    const hash = await written('试跑') && copyRef.current?.hash;
    if (hash) trial.start(hash, () => client.trialCopy(copyId));
  }

  async function prepareDiff() {
    const local = filesRef.current;
    let header: LaneHeader;
    try {
      header = parseHeader(local['LANE.md'] ?? '', undefined, TICKET_LANE_FIELDS);
    } catch (caught) {
      throw new Error(`无法保存：${errorText(caught)}`);
    }
    let before: ContentDiff | undefined;
    const formal = copyRef.current?.lastSavedName;
    const read = formal ? await client.read(formal).catch(caught => { if (laneBroken(caught)) return undefined; throw caught; }) : undefined;
    if (read) {
      before = {
        name: read.header.lane, summary: read.header.summary, header: read.header,
        body: laneBodyText(read.files['LANE.md'] ?? ''), agent: read.files[LANE_AGENT_FILE],
        files: { ...briefFiles(read.files), ...(read.trial !== undefined && { [LANE_TRIAL_FILE]: read.trial }) },
      };
    }
    const after: ContentDiff = {
      name: header.lane, summary: header.summary, header,
      body: laneBodyText(local['LANE.md'] ?? ''), agent: local[LANE_AGENT_FILE], files: briefFiles(local),
    };
    const info: PreparedSave = { name: header.lane, formal: Boolean(formal), ...(before ? { diff: diffContent(before, after) } : {}) };
    return { info, read, local };
  }

  async function refreshCopy() {
    const fresh = await client.readCopy(copyId);
    copyRef.current = fresh;
    if (alive.current) {
      setCopy(fresh);
      if (!pendingRef.current.size) {
        filesRef.current = fresh.files;
        setFiles(fresh.files);
      }
    }
    return fresh;
  }

  async function runSaveStep<T>(work: () => Promise<T>): Promise<T | undefined> {
    if (busy || saving) return undefined;
    setSaving(true);
    setSaveError('');
    setSavePending(false);
    setError('');
    try {
      if (!await written('保存')) return undefined;
      return await work();
    } catch (caught) {
      setError(errorText(caught));
      return undefined;
    } finally {
      setSaving(false);
    }
  }

  async function openSave(): Promise<SaveChoice | undefined> {
    return runSaveStep(async () => {
      const current = await refreshCopy();
      if (!current || current.moved) return undefined;
      const untouched = Boolean(current.lastSavedName && current.hash === current.baseHash && !pendingRef.current.size && current.header !== null);
      if (untouched) {
        onBack?.();
        return undefined;
      }
      const { info, read, local } = await prepareDiff();
      const onlyTrial = Boolean(read && current.canOverwrite && sameNonTrial(read.files, local));
      const direct = !current.lastSavedName || !read || onlyTrial;
      const hasBase = Boolean(current.builtin || origin);
      const nextLabel = current.nextVersion ? laneVersionName(hasBase, current.nextVersion) : undefined;
      const overwriteLabel = current.canOverwrite && current.began ? laneVersionName(hasBase, current.began) : undefined;
      preparedRef.current = { ...info, overwriteLabel, nextLabel };
      if (direct) {
        const version = onlyTrial || !current.lastSavedName ? undefined : nextLabel;
        setSaveInfo({ ...info, overwrite: false, ...(version ? { version } : {}) });
        setSaveOpen(true);
        return undefined;
      }
      const currentShared = !current.canOverwrite && current.began && current.lastSavedName
        ? await client.versions(current.lastSavedName).then(
          rows => Boolean(rows.find(row => row.label === current.began)?.shared?.length),
          () => false,
        )
        : false;
      const note = !current.canOverwrite
        ? shareOverwriteNote({ builtin: current.builtin, origin, hasCurrent: Boolean(current.began), currentShared })
        : undefined;
      return {
        next: nextLabel ?? laneVersionName(hasBase, current.nextVersion),
        ...(overwriteLabel && { overwrite: overwriteLabel }),
        ...(note && { note }),
      };
    });
  }

  async function saveAsNewVersion() {
    await runSaveStep(async () => {
      const current = await refreshCopy();
      const { info } = await prepareDiff();
      const version = current.nextVersion ? laneVersionName(current.builtin, current.nextVersion) : undefined;
      setSaveInfo({ ...info, overwrite: false, ...(version ? { version } : {}) });
      setSaveOpen(true);
    });
  }

  function chooseSave(overwrite: boolean) {
    const prepared = preparedRef.current;
    if (!prepared) return;
    const version = overwrite ? prepared.overwriteLabel : prepared.nextLabel;
    setSaveInfo({ ...prepared, overwrite, ...(version ? { version } : {}) });
    setSaveOpen(true);
  }

  async function confirmSave() {
    if (!copyRef.current || !saveInfo || saving) return;
    setSaving(true);
    setSaveError('');
    setSavePending(false);
    try {
      const read = await client.saveCopy(copyRef.current.id, saveInfo.overwrite ? { overwrite: true } : undefined);
      if (!alive.current) return;
      setSaveOpen(false);
      onSaved?.(read);
    } catch (caught) {
      if (laneConflict(caught)) {
        const fresh = await refreshCopy().catch(() => undefined);
        if (!alive.current) return;
        if (fresh?.moved) {
          setSaveOpen(false);
          return;
        }
      }
      if (alive.current) {
        setSavePending(pendingSave(caught));
        setSaveError(failedText('保存失败', caught));
      }
    } finally {
      if (alive.current) setSaving(false);
    }
  }

  async function confirmRestart() {
    const current = copyRef.current;
    if (!current || !current.lastSavedName || restarting || busy) return;
    setRestarting(true);
    setRestartError('');
    try {
      clearTimer();
      pendingRef.current.clear();
      await flushingRef.current;
      await client.discardCopy(current.id);
    } catch (caught) {
      if (alive.current) setRestartError(failedText('重新编辑失败', caught));
      if (alive.current) setRestarting(false);
      return;
    }
    try {
      const reopened = await client.openCopy({ kind: 'edit', name: current.lastSavedName, source: current.lastSavedName });
      if (!alive.current) return;
      setRestartOpen(false);
      if (reopened.id !== current.id && onRestart) onRestart(reopened.id);
      else reloadLatest();
    } catch (caught) {
      if (alive.current) {
        setRestartOpen(false);
        onDiscarded?.(failedText('重新编辑失败', caught));
      }
    } finally {
      if (alive.current) setRestarting(false);
    }
  }

  async function confirmDiscard() {
    if (!copyRef.current || discardBusy) return;
    setDiscardBusy(true); setDiscardError(''); setDiscardPending(false);
    try {
      await client.discardCopy(copyRef.current.id);
      if (!alive.current) return;
      clearTimer(); pendingRef.current.clear(); setDiscardOpen(false);
      onDiscarded?.();
    } catch (caught) {
      if (alive.current) { setDiscardPending(pendingSave(caught)); setDiscardError(failedText('放弃失败', caught)); }
    } finally {
      if (alive.current) setDiscardBusy(false);
    }
  }

  if (loading && !copy) return <p className="wf-muted" role="status">正在读取工作流副本…</p>;
  if (loadError && !copy) return <div role="alert" className="wf-detail-error">
    <ErrorDetail>{loadError}</ErrorDetail>
    <Button size="small" onClick={() => setReloadTick(value => value + 1)}>重试读取</Button>
  </div>;
  if (!copy) return null;

  const invalidHeader = copy.header === null && !headerDraft.current;
  const laneMd = files['LANE.md'] ?? '';
  const liveHeader = headerOf(laneMd);
  const header = liveHeader ?? headerDraft.current ?? copy.header;
  const ticket = header ? isTicketLane(header) : false;
  const backLabel = ticket ? '返工' : '退回';
  const steps = header?.steps ?? [], noSteps = !invalidHeader && !steps.length;
  const paths = Object.keys(files).filter(path => path !== LANE_AGENT_FILE).sort((a, b) => a === 'LANE.md' ? -1 : b === 'LANE.md' ? 1 : a.localeCompare(b));
  const markdown = active.endsWith('.md');
  const locked = busy || saving || discardBusy || restarting || Boolean(conflict);
  const dropdown = Boolean(copy.lastSavedName && dirty && !copy.moved && !invalidHeader);
  const fixedName = Boolean(copy.builtin || origin);
  const nameHint = copy.builtin ? '内置工作流不能改名；要换名字请点「复制一份」。'
    : origin ? '从 AIHub 安装的工作流不能改名；要换名字请点「复制一份」。' : undefined;
  const onFileInput = (path: string) => (event: ChangeEvent<HTMLTextAreaElement | HTMLInputElement>) => edit(path, event.target.value);
  const editHeader = (field: 'lane' | 'summary', value: string) => { const base = headerOf(laneMd) ?? headerDraft.current ?? copyRef.current?.header; if (base) { headerDraft.current = { ...base, [field]: value }; edit('LANE.md', formatLane(headerDraft.current, laneBodyText(laneMd))); } };

  return <section className="wf-copy-editor" aria-label="副本编辑">
    <div className="wf-copy-status">
      <span className="pf-tag" data-tone={dirty ? 'blue' : undefined} role="status">
        {busy ? '工作流会话回复中 · 编辑已锁定' : dirty ? '有未保存改动' : '无未保存改动'}
      </span>
      <span className="wf-muted">副本 {copy.id}</span>
      <div className="wf-copy-actions">
        {noSteps && <span id={saveNote} className="wf-muted">至少要有一个步骤</span>}
        <Button disabled={locked || noSteps || invalidHeader} busy={trial.run?.busy} onClick={() => void startTrial()}>试跑</Button>
        <SaveMenu dropdown={dropdown} busy={saving} disabled={locked || noSteps || copy.moved}
          aria-describedby={noSteps ? saveNote : undefined} onOpen={openSave} onChoose={chooseSave} />
        <Button kind="danger-outline" disabled={locked} onClick={() => { setDiscardError(''); setDiscardPending(false); setDiscardOpen(true); }}>放弃改动</Button>
      </div>
    </div>
    {busy && <p className="wf-muted" role="status">会话回复中，表单只读，保存与放弃已禁用；回复结束后会重新读取副本。</p>}
    {copy.moved && <section className="pf-notice" aria-label="在用的内容换过了">
      <span role="status">开始编辑以后，在用的内容换过了。</span>
      <div>
        <Button size="small" disabled={busy || saving} busy={restarting} onClick={() => { setRestartError(''); setRestartOpen(true); }}>重新编辑</Button>
        <Button size="small" busy={saving} disabled={locked || noSteps} onClick={() => void saveAsNewVersion()}>存成新版本</Button>
      </div>
    </section>}
    {conflict && <div className="wf-copy-conflict" role="alert">
      <p className="wf-error">冲突：{conflict}</p>
      <div className="wf-copy-actions">
        <Button size="small" onClick={reloadLatest}>载入最新</Button>
        <Button size="small" kind="primary" disabled={busy} onClick={() => void overwrite()}>覆盖</Button>
      </div>
    </div>}
    {error && <p className="wf-error" role="alert">{error}</p>}
    {invalidHeader && <div className="wf-copy-errors" role="alert">
      <p className="wf-error">LANE.md 头部解析失败，已切换到 Markdown 原文编辑：</p>
      <ul>{copy.errors.map((item, index) => <li key={index}>{item}</li>)}</ul>
    </div>}

    {!invalidHeader && <>
      <section className="wf-copy-head-form" aria-label="工作流头部">
        <Field label="名称" hint={nameHint}>
          <input aria-label="工作流名称" disabled={locked || fixedName} value={header?.lane ?? ''}
            onChange={event => editHeader('lane', event.target.value)} />
        </Field>
        <Field label="说明">
          <input aria-label="工作流说明" disabled={locked} value={header?.summary ?? ''} onChange={event => editHeader('summary', event.target.value)}/>
        </Field>
      </section>
      <TrialResult run={trial.run} onPath={trial.choose} onAsk={onAskTrial}/>
      <section className="wf-copy-graph" aria-label="步骤图编辑">
        <h2>步骤图</h2>
        {noSteps
          ? <p className="wf-empty">还没有步骤，在左边告诉 AI 你想要什么流程</p>
          : <LaneGraph steps={steps} trial={trial.row} backLabel={backLabel} />}
      </section>
    </>}

    <nav className="wf-copy-files" aria-label="副本文件">
      {paths.map(path => <button key={path} type="button" className="wf-copy-file"
        aria-pressed={active === path} onClick={() => setActive(path)}>
        {path === 'LANE.md' ? '正文 · LANE.md' : path}
      </button>)}
    </nav>

    {active === 'LANE.md' ? <section className="wf-copy-pane" aria-label="LANE.md 编辑">
      {invalidHeader ? <>
        <h2>LANE.md 原文</h2>
        <Field label="LANE.md 原文" error={copy.errors.join('；') || '头部解析失败'}>
          <textarea aria-label="LANE.md 原文" rows={16} disabled={locked} value={laneMd} onChange={onFileInput('LANE.md')}/>
        </Field>
      </> : <>
        <h2>正文 Markdown</h2>
        <Field label="正文 Markdown">
          <textarea aria-label="工作流正文 Markdown" rows={12} disabled={locked} value={laneBodyText(laneMd)}
            onChange={event => edit('LANE.md', replaceBody(laneMd, event.target.value))}/>
        </Field>
        <h2>正文预览</h2>
        <div className="wf-markdown"><SafeSessionMarkdown text={laneBodyText(laneMd)}/></div>
      </>}
    </section> : <section className="wf-copy-pane" aria-label={`${active} 编辑`}>
      <h2>{active}</h2>
      <Field label={`${active} 内容${markdown ? '（Markdown）' : ''}`}>
        <textarea aria-label={`${active} 内容`} rows={14} disabled={locked} value={files[active] ?? ''} onChange={onFileInput(active)}/>
      </Field>
      {markdown && <>
        <h2>预览</h2>
        <div className="wf-markdown"><SafeSessionMarkdown text={files[active] ?? ''}/></div>
      </>}
    </section>}

    {renderOwn?.(files, edit, locked, ticket)}

    {saveOpen && saveInfo && <Dialog title={`保存 ${saveInfo.name}？`} size="medium" onClose={() => { if (!saving) setSaveOpen(false); }}
      footer={<>
        <Button disabled={saving} onClick={() => setSaveOpen(false)}>取消</Button>
        <Button kind="primary" disabled={saving || busy} busy={saving} onClick={() => void confirmSave()}>确认保存</Button>
      </>}>
      <p>{savePrompt(saveInfo)}</p>
      {saveInfo.diff && <ul className="wf-copy-diff" aria-label="保存差异">{saveInfo.diff.map((line, index) => <li key={index}>{line}</li>)}</ul>}
      {saveError && <div role="alert" className="wf-error">
        <p>{saveError}</p>
        {savePending && <p>存在待完成保存，请先重存或处理冲突。</p>}
      </div>}
    </Dialog>}

    {restartOpen && <Dialog title={`重新编辑「${copy.lastSavedName}」？`} size="small" onClose={() => { if (!restarting) setRestartOpen(false); }}
      footer={<>
        <Button disabled={restarting} onClick={() => setRestartOpen(false)}>取消</Button>
        <Button kind="danger" busy={restarting} onClick={() => void confirmRestart()}>重新编辑</Button>
      </>}>
      <p>没保存的修改会删掉，从现在在用的内容开始。</p>
      {restartError && <div role="alert" className="wf-error"><p>{restartError}</p></div>}
    </Dialog>}

    {discardOpen && <Dialog title="放弃改动？" size="small" onClose={() => { if (!discardBusy) setDiscardOpen(false); }}
      footer={<>
        <Button disabled={discardBusy} onClick={() => setDiscardOpen(false)}>取消</Button>
        <Button kind="danger" busy={discardBusy} onClick={() => void confirmDiscard()}>放弃改动</Button>
      </>}>
      <p>放弃后将丢弃副本里未保存的改动并回到列表；已经保存过的正式版本不会删除。</p>
      {discardError && <div role="alert" className="wf-error">
        <p>{discardError}</p>
        {discardPending && <p>该副本有待完成的保存，请先重新保存或删除工作流。</p>}
      </div>}
    </Dialog>}
  </section>;
}
