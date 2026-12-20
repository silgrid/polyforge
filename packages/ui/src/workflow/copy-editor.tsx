import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import { errorText, type LaneClient, type LaneCopyView, type LaneFiles, type LaneHeader, type LaneRead } from '@polyforge/contract';
import { formatLane, parseHeader, splitLane } from '@polyforge/workflow/model';
import { Button, Dialog, ErrorDetail, Field, SafeSessionMarkdown } from '../kit/components/index.ts';
import { LaneGraph } from './graph.tsx';
import { diffContent, type ContentDiff } from './model.ts';

const SAVE_DELAY_MS = 500;

function bodyOf(md: string) {
  try { return splitLane(md).body; } catch { const match = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(md); return match ? md.slice(match[0].length) : md; }
}
function filesExceptLane(files: LaneFiles): LaneFiles {
  const out: LaneFiles = {};
  for (const [path, content] of Object.entries(files)) if (path !== 'LANE.md') out[path] = content;
  return out;
}
function headerOf(md: string): LaneHeader | null {
  try { return parseHeader(md); } catch { return null; }
}
function replaceBody(md: string, body: string) {
  try { const old = splitLane(md).body; return md.slice(0, md.length - old.length) + body; }
  catch { const match = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(md); return match ? match[0] + body : body; }
}
function headerField(md: string, field: string, value: string) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(md);
  if (!match) return md;
  const line = `${field}: ${JSON.stringify(value)}`;
  const pattern = new RegExp(`^${field}:.*$`, 'm');
  let yaml = match[1]!;
  yaml = pattern.test(yaml) ? yaml.replace(pattern, () => line) : `${yaml}\n${line}`;
  return `---\n${yaml}\n---\n${md.slice(match[0].length)}`;
}
function readField(md: string, field: string): string {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(md);
  if (!match) return '';
  const line = new RegExp(`^${field}:\\s*(.*)$`, 'm').exec(match[1]!) ?.[1]?.trim() ?? '';
  if (line.startsWith('"')) { try { const value: unknown = JSON.parse(line); if (typeof value === 'string') return value; } catch { /* raw */ } }
  if (line.startsWith("'") && line.endsWith("'")) return line.slice(1, -1).replace(/''/g, "'");
  return line;
}
function parseCopyHeader(files: LaneFiles): LaneHeader | null {
  return headerOf(files['LANE.md'] ?? '');
}
const conflictText = (text: string) => /lane-conflict|changed since|冲突|changed|409/i.test(text);

/** The edit-copy editor: LANE.md head form, step graph, Markdown body and brief files, debounced per-file writes. */
export function WorkflowCopyEditor({ client, copyId, busy, onSaved, onDiscarded }: {
  client: LaneClient; copyId: string; busy: boolean;
  onSaved?: (read: LaneRead) => void; onDiscarded?: () => void;
}) {
  const [copy, setCopy] = useState<LaneCopyView>();
  const [files, setFiles] = useState<LaneFiles>({});
  const [active, setActive] = useState('LANE.md');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [conflict, setConflictState] = useState('');
  const [saving, setSaving] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveInfo, setSaveInfo] = useState<{ name: string; formal: boolean; diff: string[] }>();
  const [saveError, setSaveError] = useState('');
  const [discardOpen, setDiscardOpen] = useState(false);
  const [discardError, setDiscardError] = useState('');
  const [discardBusy, setDiscardBusy] = useState(false);
  const alive = useRef(true);
  const copyRef = useRef<LaneCopyView | undefined>(undefined);
  const filesRef = useRef<LaneFiles>({});
  const busyRef = useRef(busy);
  const conflictRef = useRef(false);
  const pendingRef = useRef(new Map<string, string>());
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flushingRef = useRef<Promise<void> | null>(null);
  const prevBusy = useRef(busy);
  busyRef.current = busy;
  filesRef.current = files;

  function setConflict(value: string) { conflictRef.current = Boolean(value); setConflictState(value); }
  function clearTimer() { if (timerRef.current !== undefined) { clearTimeout(timerRef.current); timerRef.current = undefined; } }

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; clearTimer(); };
  }, []);

  useEffect(() => {
    let activeLoad = true;
    setLoading(true); setLoadError('');
    clearTimer(); pendingRef.current.clear(); setConflict('');
    client.readCopy(copyId).then(view => {
      if (!activeLoad) return;
      copyRef.current = view; filesRef.current = view.files;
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
    if (prevBusy.current && !busy) { setReloadTick(value => value + 1); }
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
          if (!alive.current) return;
          const oldContent = current?.files[path];
          const mismatch = next.files[path] !== content || (!omitIfHash && current?.hash !== undefined && next.hash === current.hash && oldContent !== content);
          if (mismatch) {
            setConflict('副本写入后与预期不符，可能已被其他操作修改。请载入最新，或覆盖重写当前内容。');
            return;
          }
          if (pendingRef.current.get(path) === content) pendingRef.current.delete(path);
          copyRef.current = next; setCopy(next);
          setFiles(previous => {
            const merged = { ...next.files };
            for (const [pendingPath, pendingContent] of pendingRef.current) merged[pendingPath] = pendingContent;
            return merged;
          });
          setError('');
        } catch (caught) {
          if (!alive.current) return;
          const text = errorText(caught);
          if (conflictText(text)) setConflict(text);
          else setError(text);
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

  async function openSave() {
    if (busy || saving) return;
    setSaving(true); setSaveError('');
    try {
      clearTimer();
      await doFlush(false);
      if (conflictRef.current) return;
      const local = filesRef.current;
      const laneCurrent = local['LANE.md'] ?? '';
      let header = parseCopyHeader(local);
      if (!header && copyRef.current?.header) {
        const lane = readField(laneCurrent, 'lane'), summary = readField(laneCurrent, 'summary');
        if (lane && summary) header = { ...copyRef.current.header, lane, summary };
      }
      if (!header) {
        const reason = copyRef.current?.errors.join('；') || 'LANE.md 头部解析失败';
        throw new Error(`无法保存：${reason}`);
      }
      let before: ContentDiff | undefined;
      try {
        const read = await client.read(header.lane);
        before = { name: read.header.lane, summary: read.header.summary, header: read.header, body: bodyOf(read.files['LANE.md'] ?? ''), files: filesExceptLane(read.files) };
      } catch (caught) {
        const text = errorText(caught);
        if (!/404|not[- ]?found|不存在/i.test(text)) throw caught;
      }
      const after: ContentDiff = { name: header.lane, summary: header.summary, header, body: bodyOf(local['LANE.md'] ?? ''), files: filesExceptLane(local) };
      setSaveInfo({ name: header.lane, formal: Boolean(before), diff: before ? diffContent(before, after) : [] });
      setSaveOpen(true);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setSaving(false);
    }
  }

  async function confirmSave() {
    if (!copyRef.current || saving) return;
    setSaving(true); setSaveError('');
    try {
      const read = await client.saveCopy(copyRef.current.id);
      if (!alive.current) return;
      setSaveOpen(false);
      onSaved?.(read);
    } catch (caught) {
      if (alive.current) setSaveError(errorText(caught));
    } finally {
      if (alive.current) setSaving(false);
    }
  }

  async function confirmDiscard() {
    if (!copyRef.current || discardBusy) return;
    setDiscardBusy(true); setDiscardError('');
    try {
      await client.discardCopy(copyRef.current.id);
      if (!alive.current) return;
      clearTimer(); pendingRef.current.clear(); setDiscardOpen(false);
      onDiscarded?.();
    } catch (caught) {
      if (alive.current) setDiscardError(errorText(caught));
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

  const invalidHeader = copy.header === null || copy.errors.length > 0;
  const laneMd = files['LANE.md'] ?? '';
  const liveHeader = parseCopyHeader(files);
  const dirty = copy.hash !== copy.baseHash || pendingRef.current.size > 0;
  const paths = Object.keys(files).sort((a, b) => a === 'LANE.md' ? -1 : b === 'LANE.md' ? 1 : a.localeCompare(b));
  const locked = busy || saving || discardBusy;
  const onFileInput = (path: string) => (event: ChangeEvent<HTMLTextAreaElement | HTMLInputElement>) => edit(path, event.target.value);

  return <section className="wf-copy-editor" aria-label="副本编辑">
    <div className="wf-copy-status">
      <span className={`wf-pill${dirty ? ' wf-local-pill' : ''}`} role="status">
        {busy ? '工作流会话回复中 · 编辑已锁定' : dirty ? '有未保存改动' : '无未保存改动'}
      </span>
      <span className="wf-muted">副本 {copy.id}</span>
      <div className="wf-copy-actions">
        <Button kind="primary" disabled={locked} busy={saving} onClick={() => void openSave()}>保存</Button>
        <Button kind="danger" disabled={locked} onClick={() => { setDiscardError(''); setDiscardOpen(true); }}>放弃改动</Button>
      </div>
    </div>
    {busy && <p className="wf-muted" role="status">会话回复中，表单只读，保存与放弃已禁用；回复结束后会重新读取副本。</p>}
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
        <Field label="名称">
          <input aria-label="工作流名称" disabled={locked} value={readField(laneMd, 'lane')}
            onChange={event => edit('LANE.md', headerField(laneMd, 'lane', event.target.value))}/>
        </Field>
        <Field label="说明">
          <input aria-label="工作流说明" disabled={locked} value={readField(laneMd, 'summary')}
            onChange={event => edit('LANE.md', headerField(laneMd, 'summary', event.target.value))}/>
        </Field>
      </section>
      <section className="wf-copy-graph" aria-label="步骤图编辑">
        <h2>步骤图</h2>
        <LaneGraph steps={(liveHeader ?? copy.header ?? { steps: [] }).steps}/>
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
          <textarea aria-label="工作流正文 Markdown" rows={12} disabled={locked} value={bodyOf(laneMd)}
            onChange={event => edit('LANE.md', replaceBody(laneMd, event.target.value))}/>
        </Field>
        <h2>正文预览</h2>
        <div className="wf-markdown"><SafeSessionMarkdown text={bodyOf(laneMd)}/></div>
      </>}
    </section> : <section className="wf-copy-pane" aria-label={`${active} 编辑`}>
      <h2>{active}</h2>
      <Field label={`${active} 内容（Markdown）`}>
        <textarea aria-label={`${active} 内容`} rows={14} disabled={locked} value={files[active] ?? ''} onChange={onFileInput(active)}/>
      </Field>
      <h2>预览</h2>
      <div className="wf-markdown"><SafeSessionMarkdown text={files[active] ?? ''}/></div>
    </section>}

    {saveOpen && saveInfo && <Dialog title={`保存 ${saveInfo.name}？`} size="medium" onClose={() => { if (!saving) setSaveOpen(false); }}
      footer={<>
        <Button disabled={saving} onClick={() => setSaveOpen(false)}>取消</Button>
        <Button kind="primary" busy={saving} onClick={() => void confirmSave()}>确认保存</Button>
      </>}>
      <p>{saveInfo.formal ? '保存前确认副本相对正式版本的差异：' : '新建工作流：当前还没有正式版本，保存后将创建新版本。'}</p>
      {saveInfo.formal && <ul className="wf-copy-diff" aria-label="保存差异">{saveInfo.diff.map((line, index) => <li key={index}>{line}</li>)}</ul>}
      {saveError && <div role="alert" className="wf-error">
        <p>保存失败：{saveError}</p>
        {/待完成保存/.test(saveError) && <p>存在待完成保存，请先重存或处理冲突。</p>}
      </div>}
    </Dialog>}

    {discardOpen && <Dialog title="放弃改动？" size="small" onClose={() => { if (!discardBusy) setDiscardOpen(false); }}
      footer={<>
        <Button disabled={discardBusy} onClick={() => setDiscardOpen(false)}>取消</Button>
        <Button kind="danger" busy={discardBusy} onClick={() => void confirmDiscard()}>放弃改动</Button>
      </>}>
      <p>放弃后将丢弃副本里未保存的改动并回到列表；已经保存过的正式版本不会删除。</p>
      {discardError && <div role="alert" className="wf-error">
        <p>放弃失败：{discardError}</p>
        {/待完成保存/.test(discardError) && <p>该副本有待完成的保存，请先重新保存或删除工作流。</p>}
      </div>}
    </Dialog>}
  </section>;
}
