import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText } from '../shared/contract.ts';
import { connectionLost, HostError, writeRefused } from './host-login.ts';
import { onHostNotice } from '../shared/page-stream.ts';
import { dateMinute } from './format.ts';
import { ToolCardContext } from './SessionTools.tsx';
import { Button, ConfirmDialog, EmptyState, ErrorDetail, toast, useClosed } from './ui/index.ts';
import { deleteDraft, draftDiff, findings as readFindings, patchDraft, readDraft, simulateDraft, validateDraft } from './workflow-client.ts';
import type { Draft, FileDiff, Finding } from './workflow-client.ts';
import { WorkflowDag } from './workflow-dag.tsx';
import { simulationTrace } from './workflow-model.ts';
import { DiffView, finalLabel, Findings, LaneDocs, scenarioLabel, StepInspector, TimelineView } from './workflow-parts.tsx';
import { patchCards } from './workflow-patch.tsx';
import { PublishReview } from './workflow-publish.tsx';
import { useAfterOutage, useReadAgain } from './after-outage.ts';

/**
 * The editor's chat: App opens the draft's workflow-author session through the shell's session bridge (the host makes it
 * on the first request and leaves it out of its session list) and renders the shell's session component for it.
 */
export type RenderChat = (chat: { draftId: string; workspace: string; lane: string; onChange: () => void; opening?: string }) => ReactNode;
type Tab = 'diff' | 'checks' | 'tests' | 'docs' | 'files';
const tabs: [Tab, string][] = [['diff', '改动'], ['checks', '校验'], ['tests', '测试案例'], ['docs', '文档'], ['files', '手动编辑']];
const authors = { import: '导入', owner: '手动', ai: 'AI' };

/**
 * A draft's editor (WF design §2.4): the AI conversation on the left, on the right the draft's DAG with a step inspector
 * and the tabs 改动 / 校验 / 测试案例 / 文档 / 手动编辑. Every edit — the AI's tools or a file written here — is a patch the
 * host checks before it becomes the next rev; the page reads the draft again when the host says it changed. The
 * conversation shows each patch as a card (workflow-patch.tsx) whose steps open on the DAG. Narrower than 900 px the
 * editor is one column, the conversation above the preview and foldable. `readOnly` (a phone, owner 12-04 Q4) shows the
 * draft without the conversation, editing or publishing.
 */
export function WorkflowEditor({ draftId, onBack, onGone, onPublished, renderChat, readOnly, publishBlocked, opening }: {
  draftId: string; onBack: () => void; onGone: () => void; onPublished: (lane: string, profile: string, version: number) => void;
  renderChat?: RenderChat; readOnly: boolean;
  /** What the conversation starts with (the suggestions an analysis chose): it opens at once, the text in its composer, and a new lane's first publish installs it by default. */
  opening?: string;
  /** Why nothing can be published from this workspace (no AIHub mapped, or none supports public workflows); publishing is greyed out. */
  publishBlocked?: string;
}) {
  const [draft, setDraft] = useState<Draft>();
  const [error, setError] = useState<string>();
  const [tab, setTab] = useState<Tab>('diff');
  const [selected, setSelected] = useState<string>();
  const [scenario, setScenario] = useState<string>();
  const [chatOpen, setChatOpen] = useState(Boolean(opening));
  // One column (narrower than 900 px): the conversation folds away so the preview has the page.
  const [chatFolded, setChatFolded] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [discarding, setDiscarding] = useState<{ busy?: true; error?: string }>();
  // Whether the discard confirmation is still on screen: closing it never waits for the delete (owner 12-03).
  const discardShown = useRef(discarding);
  discardShown.current = discarding;
  const closed = useClosed();
  const reading = useRef<AbortController>(undefined);
  const graph = useRef<HTMLElement>(null);
  const steps = useRef<readonly string[]>([]);
  steps.current = draft?.rev.show?.steps.map(item => item.id) ?? [];
  // A patch card's step: selected on the DAG, which comes into view (below the conversation in one column).
  const showStep = useCallback((id: string) => {
    if (!steps.current.includes(id)) {
      toast(`草稿当前版本里没有步骤 ${id}。`);
      return;
    }
    setSelected(id);
    graph.current?.scrollIntoView({ block: 'nearest' });
  }, []);
  const toolCard = useMemo(() => patchCards(draftId, showStep), [draftId, showStep]);

  // No answer is the connection bar's to say: the read stays under way and goes again once the connection is back.
  const lost = useReadAgain(() => reload());
  const reload = useCallback(() => {
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    readDraft(draftId, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      setDraft(value);
      setError(undefined);
    }, failure => {
      if (controller.signal.aborted) return;
      if (failure instanceof HostError && failure.code === 'not-found') onGone();
      else if (connectionLost(failure)) lost();
      else setError(errorText(failure));
    });
  }, [draftId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    reload();
    return () => reading.current?.abort();
  }, [reload]);
  // The host says when a draft changed (WFS §4): a rev, a refused patch, a simulation, publishing, deleting.
  useEffect(() => onHostNotice(frame => {
    if (frame.type === 'workflow-draft' && frame.draftId === draftId) {
      if (frame.change === 'deleted') onGone();
      else reload();
    }
  }), [draftId, reload]); // eslint-disable-line react-hooks/exhaustive-deps

  // A draft with a session opens its conversation at once; one without starts it on request.
  const chatShown = chatOpen || Boolean(draft?.sessionId);

  async function discard() {
    setDiscarding({ busy: true });
    try {
      await deleteDraft(draftId);
      toast('已放弃草稿');
      onGone();
    } catch (failure) {
      const busy = failure instanceof HostError && failure.code === 'session-busy';
      const error = busy ? '草稿的 AI 对话正在运行或等待答复，请先停止它。' : errorText(failure);
      if (discardShown.current && !closed.current) setDiscarding({ error });
      else toast(`${busy ? '没有放弃草稿' : '放弃草稿出错'}：${error}`, { tone: 'error' });
    }
  }

  if (!draft) {
    return <section className="wf-editor" aria-label="编辑工作流">
      <button type="button" className="shell-button wf-link" data-back-action onClick={onBack}>返回列表</button>
      {error ? <EmptyState tone="alert" actions={<Button onClick={reload}>重试</Button>}>无法读取草稿：{error}</EmptyState>
        : <p className="wf-muted" role="status">正在读取草稿…</p>}
    </section>;
  }
  const rev = draft.rev;
  const lane = rev.show;
  const step = lane?.steps.find(item => item.id === selected);
  const run = rev.simulate?.scenarios.find(item => item.name === scenario);
  const errors = rev.findings.filter(item => item.severity === 'error').length;
  return <section className="wf-editor" data-read-only={readOnly || undefined} aria-label={`编辑工作流 ${draft.lane}`}>
    <header className="wf-editor-head">
      <button type="button" className="shell-button wf-link" data-back-action onClick={onBack}>返回列表</button>
      <h2 tabIndex={-1}>{draft.lane}<small className="wf-badge">草稿 rev {draft.head}</small>
        {draft.editing && draft.base.source === 'public' && <small className="wf-badge">编辑公共工作流（来自 v{draft.base.version}）</small>}
        {draft.derivedFrom && <small className="wf-badge" data-tone="blue">克隆自 {draft.derivedFrom.replace(/#.*$/, '')}</small>}
        {draft.published && <small className="wf-badge" data-tone="green">已发布 v{draft.published.version}</small>}</h2>
      <p className="wf-editor-status" role="status">
        {draft.rejected ? <span className="wf-error">✗ 最后一次{draft.rejected.author === 'ai' ? ' AI ' : '手动'}修改被拒（rev 仍为 {draft.head}）</span>
          : rev.ok ? <span className="wf-ok">✓ rev {rev.rev} 已校验</span>
            : <span className="wf-error">rev {rev.rev} 有 {errors} 个错误{rev.author === 'import' ? '（导入的内容，修改后须通过校验）' : ''}</span>}
      </p>
      {!readOnly && <div className="wf-actions">
        <Button kind="primary" disabled={!rev.ok || Boolean(publishBlocked)} title={publishBlocked ?? (rev.ok ? undefined : '校验通过后才能发布')}
          onClick={() => setPublishing(true)}>发布到 AIHub…</Button>
        <Button kind="danger" onClick={() => setDiscarding({})}>放弃草稿</Button>
      </div>}
    </header>
    {readOnly && <p className="wf-notice" role="note">手机上只能查看草稿：编辑工作流请在电脑或平板上打开。</p>}
    {!readOnly && publishBlocked && <p className="wf-notice" role="note">{publishBlocked}</p>}
    <div className="wf-editor-body">
      {!readOnly && <div className="wf-chat" data-folded={chatFolded || undefined}>
        <button type="button" className="shell-button wf-link wf-chat-toggle" aria-expanded={!chatFolded} onClick={() => setChatFolded(value => !value)}>
          {chatFolded ? '展开 AI 对话' : '收起 AI 对话'}</button>
        {/* Folded, the conversation stays mounted: its stream and unsent text go on. */}
        <div className="wf-chat-body" hidden={chatFolded}>
          {chatShown && renderChat ? <ToolCardContext.Provider value={toolCard}>
            {renderChat({ draftId: draft.id, workspace: draft.workspace, lane: draft.lane, onChange: reload, ...opening ? { opening } : {} })}</ToolCardContext.Provider>
            : <div className="wf-chat-start">
              <h3>与 AI 一起编辑</h3>
              <p className="wf-muted">AI 只能用专用工具读写这份草稿：每次修改都先经过校验，通过才成为新版本，不能运行命令、联网或发布到 AIHub。</p>
              <Button kind="primary" disabled={!renderChat} onClick={() => setChatOpen(true)}>开始对话</Button>
            </div>}
        </div>
      </div>}
      <div className="wf-preview">
        <section ref={graph} className="wf-preview-graph" aria-label="草稿步骤图">
          {lane?.steps.length ? <WorkflowDag steps={lane.steps} landingLock={lane.landing_lock} selected={selected} label={`${draft.lane} 草稿步骤图`}
            onSelect={id => setSelected(current => current === id ? undefined : id)} trace={run ? simulationTrace(run) : undefined} />
            : <p className="wf-muted" role="status">{lane ? `pf 无法加载 rev ${rev.rev}，无法画出步骤图；错误见「校验」。`
              : '主机未提供这个版本的步骤图，可在「文档」里查看 workflow.yaml。'}</p>}
          {step && <StepInspector step={step} onClose={() => setSelected(undefined)} />}
        </section>
        <nav className="work-segments wf-tabs" aria-label="草稿视图">
          {tabs.filter(([id]) => !readOnly || id !== 'files').map(([id, label]) => <button key={id} type="button" aria-pressed={tab === id}
            onClick={() => setTab(id)}>{label}{id === 'checks' && errors ? ` ${errors}` : ''}</button>)}
        </nav>
        {tab === 'diff' && <DraftDiff draft={draft} />}
        {tab === 'checks' && <DraftChecks draft={draft} onReload={reload} readOnly={readOnly} />}
        {tab === 'tests' && <section className="wf-tests" aria-label="测试案例">
          <div className="wf-tests-head">
            <p className="wf-muted">模拟运行用 pf 的真实状态机和桩步骤，不执行任何脚本、不连 AIHub。场景来自 <code>tests/*.yaml</code> 与自动场景。</p>
            {!readOnly && <SimulateButton draftId={draft.id} onDone={reload} />}
          </div>
          {rev.simulate ? <ul className="wf-scenarios" aria-label="场景">{rev.simulate.scenarios.map(item => <li key={item.name}>
            <button type="button" aria-pressed={scenario === item.name} data-ok={item.ok || undefined}
              onClick={() => setScenario(current => current === item.name ? undefined : item.name)}>
              <span>{scenarioLabel(item)}</span><small>{item.ok ? '✓' : '✗'} {finalLabel(item.final)}</small></button>
          </li>)}</ul> : <p className="wf-muted" role="status">rev {rev.rev} 尚未运行模拟。</p>}
          {run && <TimelineView run={run} order={lane?.steps.map(item => item.id) ?? run.steps} />}
        </section>}
        {tab === 'docs' && <LaneDocs texts={rev.files} />}
        {tab === 'files' && !readOnly && <FileEditor draft={draft} onSaved={reload} />}
        <details className="wf-revs">
          <summary>版本记录（{draft.revs.length}）</summary>
          <ol>{[...draft.revs].reverse().map(item => <li key={item.rev}><code>rev {item.rev}</code> {authors[item.author]}
            {item.note ? ` · ${item.note}` : ''}<small>{item.ok ? '✓' : `✗ ${item.errors} 个错误`}{item.at ? ` · ${dateMinute(item.at)}` : ''}</small></li>)}</ol>
        </details>
      </div>
    </div>
    {publishing && <PublishReview draft={draft} installByDefault={Boolean(opening)} onClose={() => setPublishing(false)} onPublished={(name, version, profile, installed) => {
      setPublishing(false);
      toast(`已发布 ${name} v${version}${installed}`);
      onPublished(name, profile, version);
    }} />}
    {discarding && <ConfirmDialog title="放弃草稿？" danger confirmLabel="放弃" busy={discarding.busy}
      onCancel={() => setDiscarding(undefined)} onConfirm={() => void discard()}
      message={<>
        <p>放弃草稿「{draft.lane}」？它的全部版本和 AI 对话记录都会删除，无法恢复。{draft.editing || draft.published ? 'AIHub 上已发布的版本不受影响。' : ''}</p>
        {discarding.error && <p className="wf-error" role="alert">{discarding.error}</p>}
      </>} />}
  </section>;
}

/** The head against the rev this draft published last (or blank) or the rev before it. */
function DraftDiff({ draft }: { draft: Draft }) {
  const [from, setFrom] = useState<'published' | 'previous'>('published');
  const [read, setRead] = useState<{ key: string; files?: FileDiff[]; error?: string }>();
  const key = JSON.stringify([draft.id, draft.head, from]);
  // No answer is the connection bar's to say: the read stays under way and goes again once the connection is back.
  const outage = useAfterOutage();
  useEffect(() => {
    let live = true;
    draftDiff(draft.id, from === 'previous' ? Math.max(1, draft.head - 1) : 'published').then(
      files => { if (live) setRead({ key, files }); }, error => {
        if (!live) return;
        if (connectionLost(error)) outage.lost();
        else setRead({ key, error: errorText(error) });
      });
    return () => { live = false; };
  }, [key, outage.again]); // eslint-disable-line react-hooks/exhaustive-deps
  const current = read?.key === key ? read : undefined;
  return <section className="wf-diff-tab" aria-label="改动">
    <div className="work-segments" role="group" aria-label="对比对象">
      <button type="button" aria-pressed={from === 'published'} onClick={() => setFrom('published')}>{draft.published ? `对比已发布的 v${draft.published.version}` : '对比空白'}</button>
      <button type="button" aria-pressed={from === 'previous'} disabled={draft.head < 2} onClick={() => setFrom('previous')}>对比上一版本</button>
    </div>
    {current?.error ? <ErrorDetail>{`无法读取改动：${current.error}`}</ErrorDetail>
      : current?.files ? <DiffView files={current.files} label="草稿改动" /> : <p className="wf-muted" role="status">正在读取改动…</p>}
  </section>;
}

function DraftChecks({ draft, onReload, readOnly }: { draft: Draft; onReload: () => void; readOnly: boolean }) {
  const [state, setState] = useState<{ busy?: true; error?: string; fresh?: { key: string; findings: Finding[] } }>({});
  const key = `${draft.id}:${draft.rev.rev}`;
  const shown = state.fresh?.key === key ? state.fresh.findings : draft.rev.findings;
  async function recheck() {
    setState({ busy: true });
    try {
      const result = await validateDraft(draft.id);
      setState({ fresh: { key, findings: result.findings } });
    } catch (error) { setState({ error: errorText(error) }); }
  }
  return <section className="wf-checks" aria-label="校验">
    {draft.rejected && <div className="wf-rejected" role="alert">
      <p>最后一次{draft.rejected.author === 'ai' ? ' AI ' : '手动'}修改被拒（基于 rev {draft.rejected.baseRev}）{draft.rejected.note ? `：${draft.rejected.note}` : ''}，草稿未变。</p>
      <Findings items={draft.rejected.findings} label="被拒原因" />
    </div>}
    <h3>rev {draft.rev.rev} 的校验结果</h3>
    <Findings items={shown} label={`rev ${draft.rev.rev} 校验结果`} />
    {!readOnly && <Button size="small" disabled={Boolean(state.busy)} onClick={() => void recheck().then(onReload)}>
      {state.busy ? '正在校验…' : '重新校验'}</Button>}
    {state.error && <ErrorDetail>{`无法校验：${state.error}`}</ErrorDetail>}
  </section>;
}

function SimulateButton({ draftId, onDone }: { draftId: string; onDone: () => void }) {
  const [state, setState] = useState<{ busy?: true; error?: string }>({});
  async function run() {
    setState({ busy: true });
    try {
      const result = await simulateDraft(draftId);
      setState(result.simulate || !result.error ? {} : { error: result.error });
      onDone();
    } catch (error) { setState({ error: errorText(error) }); }
  }
  return <div className="wf-simulate">
    <Button disabled={Boolean(state.busy)} onClick={() => void run()}>{state.busy ? '正在模拟…' : '运行模拟'}</Button>
    {state.error && <ErrorDetail>{`模拟没有运行：${state.error}`}</ErrorDetail>}
  </div>;
}

/** A file written by hand: the same checked patch as the AI's; a refusal leaves the draft as it was and says why. */
function FileEditor({ draft, onSaved }: { draft: Draft; onSaved: () => void }) {
  const files = draft.rev.files.map(file => file.path).sort((a, b) => a.localeCompare(b));
  const [path, setPath] = useState(files.includes('workflow.yaml') ? 'workflow.yaml' : files[0] ?? '');
  const [newPath, setNewPath] = useState('');
  const creating = path === '';
  const original = draft.rev.files.find(file => file.path === path)?.text ?? '';
  const [text, setText] = useState<{ key: string; value: string }>();
  const key = `${draft.head}:${path}`;
  const value = text?.key === key ? text.value : original;
  const [state, setState] = useState<{ busy?: true; error?: string; detail?: string; findings?: Finding[] }>({});
  const target = creating ? newPath.trim() : path;
  async function save() {
    setState({ busy: true });
    try {
      await patchDraft(draft.id, { baseRev: draft.head, path: target, text: value, create: creating, note: `手动编辑 ${target}` });
      setState({});
      setText(undefined);
      if (creating) { setPath(target); setNewPath(''); }
      onSaved();
    } catch (error) {
      if (error instanceof HostError && error.code === 'rejected') {
        setState({ error: '校验未通过，没有保存（草稿版本不变）。', findings: readFindings(error.body.findings) });
      } else if (error instanceof HostError && error.code === 'stale-rev') {
        setState({ error: `草稿已是 rev ${String(error.body.head)}（AI 刚改过），请看最新内容后再保存。` });
        onSaved();
      } else setState({ error: writeRefused(error) ? '主机拒绝了这次修改。' : errorText(error), detail: writeRefused(error) ? error.message : undefined });
    }
  }
  return <section className="wf-file-editor" aria-label="手动编辑">
    <p className="wf-muted">与 AI 的修改走同一通道：保存时先校验，通过才成为 rev {draft.head + 1}。</p>
    <div className="wf-file-editor-head">
      <select aria-label="文件" value={path} onChange={event => { setPath(event.target.value); setState({}); }}>
        {files.map(file => <option key={file} value={file}>{file}</option>)}
        <option value="">新建文件…</option>
      </select>
      {creating && <input aria-label="新文件路径" placeholder="例如 steps/check.md、tests/happy.yaml" value={newPath} spellCheck={false}
        onChange={event => setNewPath(event.target.value)} />}
    </div>
    <textarea aria-label={creating ? '新文件内容' : `${path} 内容`} spellCheck={false} rows={18} value={value}
      onChange={event => setText({ key, value: event.target.value })} />
    <Button kind="primary" disabled={Boolean(state.busy) || !target || (!creating && value === original)} onClick={() => void save()}>
      {state.busy ? '正在校验…' : '保存为新版本'}</Button>
    {state.error && <ErrorDetail detail={state.detail}>{state.error}</ErrorDetail>}
    {state.findings && <Findings items={state.findings} label="被拒原因" />}
  </section>;
}
