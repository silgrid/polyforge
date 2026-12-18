import { useEffect, useRef, useState } from 'react';
import { errorText, type LaneDraft, type LaneRead } from '@polyforge/contract';
import { Button, ConfirmDialog, Dialog, Field } from '../kit/components/index.ts';
import { ChatPanel, diffContent, useDraftChat } from './chat.tsx';
import { useDraftSession } from './draft.ts';
import { LaneForm, issueList, validateDraft } from './form.tsx';
import { laneName } from '@polyforge/workflow/model';
import type { WorkflowCreateDialogProps, WorkflowDraftEditorProps } from './types.ts';
import './workflow.css';
const nameErrorOf = (value: string) => {
  const target = value.trim();
  if (!target) return '请填写工作流名称';
  if (!/^[a-z][a-z0-9-]*$/.test(target)) return '名称需以小写字母开头，只含小写字母、数字和连字符';
  try { laneName(target); } catch { return '名称需以小写字母开头，只含小写字母、数字和连字符'; }
  return '';
};
export function WorkflowCreateDialog({ client, mode, source, initialName, initialInput, onOpened, onClose }: WorkflowCreateDialogProps) {
  const [name, setName] = useState(mode === 'clone' ? (initialName ?? (source ? `${source.name}-copy` : '')) : '');
  const [summary, setSummary] = useState('');
  const [busy, setBusy] = useState(false);
  const [nameError, setNameError] = useState('');
  const [error, setError] = useState('');
  const openedRef = useRef<LaneDraft | undefined>(undefined);
  async function create() {
    if (busy) return;
    const target = name.trim(), invalid = nameErrorOf(target);
    if (invalid) { setNameError(invalid); return; }
    if (mode === 'clone' && !source) { setError('缺少克隆来源'); return; }
    setBusy(true); setError(''); setNameError('');
    try {
      let draft = openedRef.current;
      if (!draft) {
        draft = await client.openDraft(mode === 'clone' ? { kind: 'clone', name: target, source: source!.name }
          : { kind: 'new', name: target, summary: summary.trim() });
        openedRef.current = draft;
      }
      if (initialInput) draft = await client.writeDraft(draft.id, { ifRevision: draft.revision, input: initialInput });
      onOpened(draft);
    } catch (caught) {
      const text = errorText(caught);
      if (/冲突|重名|已存在|同名|conflict|exists/i.test(text)) setNameError(text); else setError(text);
    } finally { setBusy(false); }
  }
  return <Dialog title={mode === 'clone' ? '克隆工作流' : '新建工作流'} onClose={() => { if (!busy) onClose(); }}
    onSubmit={() => void create()} footer={<>
      <Button onClick={onClose} disabled={busy}>取消</Button>
      <Button kind="primary" type="submit" busy={busy}>{busy ? '正在创建…' : '创建'}</Button>
    </>}>
    {mode === 'clone' && <p className="wf-source-note">{source
      ? `来源：${source.name}${source.builtin ? '（内置）' : ''}。克隆保留正文、说明和高级字段，保存前不改原件。` : '缺少克隆来源'}</p>}
    <Field label="工作流名称" hint={mode === 'clone' ? '为新工作流取一个名称。' : '以小写字母开头，可使用小写字母、数字和连字符。'} error={nameError}>
      <input aria-label="工作流名称" autoFocus value={name} disabled={busy} placeholder="例如 docs-review"
        onChange={event => { setName(event.target.value); setNameError(''); setError(''); }}/>
    </Field>
    {mode === 'new' && <Field label="说明"><textarea aria-label="说明" rows={3} value={summary} disabled={busy} placeholder="这个工作流要完成什么？"
      onChange={event => { setSummary(event.target.value); setError(''); }}/></Field>}
    {error && <div className="wf-error" role="alert"><p>{error}</p><Button size="small" onClick={() => void create()} disabled={busy}>重试</Button></div>}
  </Dialog>;
}
export function WorkflowDraftEditor(props: WorkflowDraftEditorProps) {
  const { client, draftId, models, onBack, onSaved, onDiscarded, registerRefresh } = props;
  const session = useDraftSession(client, draftId);
  const chat = useDraftChat(client, models, { change: session.change, flush: session.flush, adopt: session.adopt, adoptChat: session.adoptChat, hold: session.hold, snapshot: session.snapshot });
  const { draft, load, loadError, retryLoad, saveState, saveError, nameError, conflict } = session;
  const [folded, setFolded] = useState(false);
  const [busy, setBusy] = useState<'save' | 'discard' | 'back' | 'overwrite' | null>(null);
  const [actionError, setActionError] = useState('');
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [confirmOverwrite, setConfirmOverwrite] = useState(false);
  const [existing, setExisting] = useState<string[]>([]);
  const [done, setDone] = useState<'saved' | 'discarded' | null>(null);
  useEffect(() => {
    let cancelled = false;
    Promise.allSettled([client.list(), client.drafts()]).then(([lanes, drafts]) => {
      if (cancelled) return;
      const names = new Set<string>();
      if (lanes.status === 'fulfilled') for (const entry of lanes.value) names.add(entry.name);
      if (drafts.status === 'fulfilled') for (const item of drafts.value) if (item.id !== draftId) names.add(item.name);
      setExisting([...names]);
    });
    return () => { cancelled = true; };
  }, [client, draftId]);
  useEffect(() => {
    if (!registerRefresh) return;
    return registerRefresh({ id: '工作流草稿', dirty: () => session.dirty() || chat.inFlight(),
      flush: async () => { await chat.abortAndWait(); return session.flush(); } });
  }, [registerRefresh, client, draftId]);
  async function save() {
    if (!draft || busy) return;
    const list = issueList(validateDraft(draft, existing), draft.header.steps);
    if (list.length) { setActionError(`请先修正：${list.join('；')}`); return; }
    setActionError(''); setBusy('save');
    await chat.abortAndWait();
    const saved = await session.flush(), current = session.snapshot();
    if (!saved || !current) { setActionError(saveError || '草稿未能保存，请重试。'); setBusy(null); return; }
    try {
      const entry = await client.saveDraft(draftId, { ifRevision: current.revision });
      setDone('saved'); onSaved(entry as unknown as LaneRead);
    } catch (caught) { setActionError(errorText(caught)); }
    finally { setBusy(null); }
  }
  async function discard() {
    if (!draft || busy) return;
    setBusy('discard'); setActionError('');
    await chat.abortAndWait(); await session.pause();
    try {
      const current = session.snapshot();
      await client.deleteDraft(draftId, current ? { ifRevision: current.revision } : undefined);
      setConfirmDiscard(false); setDone('discarded'); onDiscarded();
    } catch (caught) { setConfirmDiscard(false); session.hold(false); setActionError(errorText(caught)); }
    finally { setBusy(null); }
  }
  async function back() {
    if (busy || !draft) return;
    setBusy('back'); setActionError('');
    await chat.abortAndWait();
    const saved = await session.flush(); setBusy(null);
    if (!saved) { setActionError(saveError || '草稿尚未保存，请重试后再返回。'); return; }
    onBack();
  }
  if (done) return <section className="wf-editor" aria-label="工作流编辑页"><p role="status">{done === 'saved' ? '保存成功，草稿已删除。' : '草稿已放弃。'}</p></section>;
  if (load === 'loading') return <section className="wf-editor" aria-label="工作流编辑页"><p role="status">正在读取草稿…</p></section>;
  if (load === 'error' || !draft) return <section className="wf-editor" aria-label="工作流编辑页">
    <p role="alert" className="wf-error">{loadError || '无法读取草稿'}</p>
    <div className="wf-detail-actions"><Button onClick={retryLoad}>重试</Button><Button onClick={onBack}>返回</Button></div>
  </section>;
  const kind = { new: '新建', edit: '编辑', clone: '克隆' }[draft.kind], sourceName = draft.base?.name;
  const heading = draft.kind === 'clone' && sourceName ? `${kind}工作流 · ${sourceName} → ${draft.name || '未命名'}`
    : draft.kind === 'edit' && sourceName ? `${kind}工作流 · ${sourceName}${draft.name !== sourceName ? ` → ${draft.name || '未命名'}` : ''}`
      : `${kind}工作流 · ${draft.name || '未命名'}`;
  const status = saveState === 'saving' ? '草稿保存中…' : saveState === 'error' ? saveError : saveState === 'saved' ? '草稿已保存' : '';
  return <section className="wf-editor" aria-label="工作流编辑页">
    <header className="wf-editor-head">
      <Button kind="plain" onClick={() => void back()} busy={busy === 'back'}>‹ 工作流</Button>
      <h1>{heading}</h1><span className="wf-pill">草稿</span>
      <Button className="wf-push" onClick={() => setFolded(value => !value)}>{folded ? '展开 AI 对话' : '收起 AI 对话'}</Button>
    </header>
    <div className={`wf-editor-workspace${folded ? ' folded' : ''}`}>
      <ChatPanel draft={draft} models={models} chat={chat} folded={folded} disabled={busy !== null} onInput={value => session.change({ input: value })}/>
      <article className="wf-editor-main"><fieldset className="wf-fieldset" disabled={busy !== null}>
        <LaneForm draft={draft} models={models} existingNames={existing} change={session.change} nameError={nameError}/>
      </fieldset>
        <details className="wf-content-diff"><summary>内容变更对比</summary>
          {draft.baseline && <section aria-label="与基线对比"><h3>与打开基线对比</h3><ul>{diffContent(draft.baseline, draft).map((line, index) => <li key={index}>{line}</li>)}</ul></section>}{draft.previous && <section aria-label="与上一修订对比"><h3>与上一修订对比</h3><ul>{diffContent(draft.previous, draft).map((line, index) => <li key={index}>{line}</li>)}</ul></section>}
          {!draft.baseline && !draft.previous && <p>暂无基线或上一修订可对比。</p>}</details>
      </article>
    </div>
    <footer className="wf-editor-foot">
      <div className="wf-foot-status">
        {status && <span role="status">{status}</span>}
        {saveState === 'error' && !conflict && <Button size="small" onClick={() => void session.retrySave()}>重试保存</Button>}
        {conflict && (conflict.latest ? <><Button size="small" onClick={() => session.loadLatest()}>载入最新草稿</Button>
          <Button size="small" kind="danger" disabled={busy !== null} onClick={() => setConfirmOverwrite(true)}>用本地修改覆盖最新</Button></>
          : <Button size="small" onClick={() => void session.retryConflict()}>重试读取最新草稿</Button>)}
        {chat.notice && <span className="wf-applied-note">{chat.notice}</span>}
        {actionError && <p className="wf-error" role="alert">{actionError}</p>}
      </div>
      <div className="wf-foot-actions">
        <Button onClick={() => void back()} busy={busy === 'back'}>返回</Button>
        <Button kind="danger" disabled={busy !== null} onClick={() => setConfirmDiscard(true)}>放弃草稿</Button>
        <Button kind="primary" busy={busy === 'save'} disabled={busy === 'discard' || busy === 'back' || busy === 'overwrite'} onClick={() => void save()}>保存到本地</Button>
      </div>
    </footer>
    {confirmDiscard && <ConfirmDialog title="放弃草稿？" message="放弃这份草稿和对话？已安装的工作流不受影响。"
      confirmLabel="确认放弃" danger busy={busy === 'discard'} onConfirm={() => void discard()} onCancel={() => { if (busy !== 'discard') setConfirmDiscard(false); }}/>}
    {confirmOverwrite && <ConfirmDialog title="用本地修改覆盖最新？" message="最新草稿的改动将被本地内容替换，已安装的工作流不受影响。"
      confirmLabel="确认覆盖" danger busy={busy === 'overwrite'} onCancel={() => setConfirmOverwrite(false)}
      onConfirm={() => { setConfirmOverwrite(false); setActionError(''); setBusy('overwrite'); void session.overwriteLatest().then(() => setBusy(null)); }}/>}
  </section>;
}
export const WorkflowEditor = WorkflowDraftEditor;
export type WorkflowEditorProps = WorkflowDraftEditorProps;
