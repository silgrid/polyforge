import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { usePhone } from './mobile-shell.ts';
import { BackIcon } from './ui/icons.tsx';
import { errorText } from '../shared/contract.ts';
import { connectionLost, writeRefused } from './host-login.ts';
import { Button, Dialog, EmptyState, ErrorDetail, Field, toast, useClosed } from './ui/index.ts';
import { deletePublicWorkflow, hubName, readPublicWorkflow, readWorkflow } from './workflow-client.ts';
import type { HubView, PublicDetail, WorkflowDetail as Detail, WorkflowRow } from './workflow-client.ts';
import { WorkflowDag } from './workflow-dag.tsx';
import { WorkflowHistory } from './workflow-history.tsx';
import { Findings, LaneBadges, LaneDocs, sharedDefinition, StepTable } from './workflow-parts.tsx';
import type { Lane } from './workflow-client.ts';
import { useAfterOutage } from './after-outage.ts';

type Read<T> = { key: string; value?: T; error?: string };

/** A lane read-only: its keys, the DAG, the step table, its findings and its documents. */
function LaneBody({ lane, texts, definitions, skills, onRecheck }: {
  lane: Lane; texts: Detail['texts']; definitions?: Detail['definitions']; skills?: Detail['skills']; onRecheck?: () => void;
}) {
  return <>
    <LaneBadges lane={lane} />
    <h3>步骤图</h3>
    {lane.steps.length ? <>
      <WorkflowDag steps={lane.steps} landingLock={lane.landing_lock} label={`${lane.name} 步骤图`} />
      <div className="wf-steps-head"><h3>步骤</h3>
        {sharedDefinition(lane.steps) && <small className="wf-steps-source">定义：{sharedDefinition(lane.steps)}</small>}</div>
      <StepTable steps={lane.steps} />
    </> : <p className="wf-muted" role="status">pf 无法加载这个工作流，无法画出步骤图；错误见下方校验结果。</p>}
    <h3>校验</h3>
    <Findings items={lane.errors} label={`${lane.name} 校验结果`} />
    {onRecheck && <Button size="small" onClick={onRecheck}>重新校验</Button>}
    <h3>文档</h3>
    <LaneDocs texts={texts} definitions={definitions} skills={skills} />
  </>;
}

/**
 * A built-in or local lane, read-only (WF design §2.3): its keys, the DAG, the step table and its documents. A built-in
 * lane offers 「克隆」 (a draft that becomes a new public workflow when published); a local lane (the workspace's own
 * `.polyforge/workflows/<lane>/`, kept by hand, run only by a host that maps the workspace) 「复制为草稿」 — under its
 * own name too: publishing that draft is how it moves to AIHub. `onBack` returns to the list on a narrow page.
 */
/**
 * A detail's 「返回列表」 and its title: a line above the title, or on a phone (polyforge#318 F-B2) the title row's 「←」,
 * the page's head hidden (workflow-view.css).
 */
function DetailTitle({ name, onBack, children }: { name: string; onBack: () => void; children: ReactNode }) {
  const phone = usePhone();
  return <>
    {!phone && <button type="button" className="shell-button wf-link wf-detail-back" data-back-action onClick={onBack}>返回列表</button>}
    <div className="wf-detail-title">
      {phone && <button type="button" className="shell-button shell-icon-button wf-detail-back" data-back-action aria-label="返回列表"
        title="返回列表" onClick={onBack}><BackIcon /></button>}
      <h2 tabIndex={-1}>{name}</h2>
    </div>
    {children}
  </>;
}

export function WorkflowDetail({ row, workspace, onBack, onCopy, onAnalyze }: {
  row: WorkflowRow; workspace: string; onBack: () => void; onCopy?: () => void;
  /** 分析: the lane's runs and suggestions (absent: no AIHub to read them from). */
  onAnalyze?: () => void;
}) {
  const key = JSON.stringify([row.source, row.name, workspace]);
  const [read, setRead] = useState<Read<Detail>>({ key });
  const [revision, setRevision] = useState(0);
  const current = read.key === key ? read : { key } as Read<Detail>;
  // No answer is the connection bar's to say: the read stays under way and goes again once the connection is back.
  const outage = useAfterOutage();
  useEffect(() => {
    const controller = new AbortController();
    setRead(previous => previous.key === key ? previous : { key });
    readWorkflow(row.name, workspace, controller.signal).then(
      value => { if (!controller.signal.aborted) setRead({ key, value }); },
      error => {
        if (controller.signal.aborted) return;
        if (connectionLost(error)) outage.lost();
        else setRead({ key, error: errorText(error) });
      });
    return () => controller.abort();
  }, [key, revision, outage.again]); // eslint-disable-line react-hooks/exhaustive-deps
  const lane = current.value?.lane;
  const local = row.source === 'workspace';
  return <section className="wf-detail" aria-label="工作流详情">
    <header className="wf-detail-head">
      <div>
        <DetailTitle name={row.name} onBack={onBack}>
        <p>{local ? '本地 · 仅映射这个工作空间的主机可执行' : '内置 · 只读'}
          {lane?.description || row.description ? ` · ${lane?.description || row.description}` : ''}</p>
        </DetailTitle>
      </div>
      <div className="wf-actions">
        {onAnalyze && <Button onClick={onAnalyze}>分析</Button>}
        {onCopy && <Button onClick={onCopy}>{local ? '复制为草稿' : '克隆'}</Button>}
      </div>
    </header>
    {local && <p className="wf-muted" role="note">本地工作流请在工作空间里手工维护（<code>.polyforge/workflows/{row.name}/</code>），它不随团队共享。
      编辑器不再改写它：复制为草稿后发布，就成为 AIHub 上的公共工作流。</p>}
    {row.shadowed && <p className="wf-error" role="alert">内置工作流里也有「{row.name}」：内置的优先，这个本地工作流永远不会运行（WFC-122）。请复制为新名字。</p>}
    {current.error ? <EmptyState tone="alert" actions={<Button onClick={() => setRevision(value => value + 1)}>重试</Button>}>
      无法读取工作流：{current.error}</EmptyState>
      : !lane ? <p className="wf-muted" role="status">正在读取工作流…</p>
        : <LaneBody lane={lane} texts={current.value?.texts ?? []} definitions={current.value?.definitions} skills={current.value?.skills}
          onRecheck={() => setRevision(value => value + 1)} />}
  </section>;
}

/**
 * A public workflow of an AIHub, read-only, at one version (the newest by default): its publisher, its versions (each
 * readable, the diff to the newest), whether the AIHub installed it. Actions (absent on a phone): 「克隆」 (a draft under
 * a new name, its derivation recorded), 「编辑新版本」 (its publisher: a draft of it under its name), 「安装」 (for every
 * project of the AIHub: one that supports public workflows, a workflow not deleted, a key that may install) and
 * 「删除」 (its publisher or an admin; the name typed). A deleted workflow keeps every version readable and clonable.
 */
export function PublicWorkflowDetail({ hub, name, workspace, onBack, onClone, onEdit, onInstall, onChanged, onAnalyze }: {
  hub: HubView; name: string; workspace: string; onBack: () => void;
  onClone?: (version: number) => void; onEdit?: (version: number) => void; onInstall?: (version: number) => void; onChanged?: () => void;
  /** 分析 an installed lane: whose it is decides whether 改进 continues it or copies it. */
  onAnalyze?: (workflow: { mine: boolean; latest: number; publisher: string }) => void;
}) {
  const [version, setVersion] = useState<number>();
  const key = JSON.stringify([hub.profile, name, version ?? 0]);
  const [read, setRead] = useState<Read<PublicDetail>>({ key });
  const [revision, setRevision] = useState(0);
  const [deleting, setDeleting] = useState(false);
  const current = read.key === key ? read : { key } as Read<PublicDetail>;
  // No answer is the connection bar's to say: the read stays under way and goes again once the connection is back.
  const outage = useAfterOutage();
  useEffect(() => {
    const controller = new AbortController();
    setRead(previous => previous.key === key ? previous : { key });
    readPublicWorkflow(hub.profile, name, { version, workspace, signal: controller.signal }).then(
      value => { if (!controller.signal.aborted) setRead({ key, value }); },
      error => {
        if (controller.signal.aborted) return;
        if (connectionLost(error)) outage.lost();
        else setRead({ key, error: errorText(error) });
      });
    return () => controller.abort();
  }, [key, revision, outage.again]); // eslint-disable-line react-hooks/exhaustive-deps
  const detail = current.value;
  const workflow = detail?.workflow;
  const deleted = workflow?.status === 'deleted';
  const shown = detail?.version ?? 0;
  const install = hub.installs.find(item => item.name === name);
  const writable = hub.registry === 'ok';
  return <section className="wf-detail" aria-label="工作流详情">
    <header className="wf-detail-head">
      <div>
        <DetailTitle name={name} onBack={onBack}>
        <p>{`公共 · ${hubName(hub)}`}{shown ? ` · v${shown}` : ''}{workflow ? ` · 发布者 ${workflow.publisher || workflow.publisherId}` : ''}
          {deleted ? ' · 作者已删除，不再更新' : ''}{detail?.lane.description ? ` · ${detail.lane.description}` : ''}</p>
        </DetailTitle>
      </div>
      {workflow && <div className="wf-actions">
        {onAnalyze && install && <Button onClick={() => onAnalyze({ mine: workflow.mine, latest: workflow.latest, publisher: workflow.publisher })}>分析</Button>}
        {onClone && <Button onClick={() => onClone(shown)}>克隆</Button>}
        {onEdit && workflow.mine && !deleted && <Button onClick={() => onEdit(workflow.latest)}>编辑新版本</Button>}
        {onInstall && !deleted && <Button kind="primary" disabled={!writable || !hub.canInstall || install?.version === shown}
          title={!writable ? hub.issue : !hub.canInstall ? '安装工作流要 AIHub 管理员或项目维护者。' : undefined}
          onClick={() => onInstall(shown)}>{!install ? '安装…' : install.version === shown ? '已安装' : install.version < shown ? '升级…' : '换成这个版本…'}</Button>}
        {onInstall && install && install.version > 1 && !deleted && <Button disabled={!writable || !hub.canInstall}
          title={!writable ? hub.issue : !hub.canInstall ? '安装工作流要 AIHub 管理员或项目维护者。' : undefined}
          onClick={() => onInstall(install.version - 1)}>回到上一版 v{install.version - 1}…</Button>}
        {onChanged && workflow.canDelete && <Button kind="danger" onClick={() => setDeleting(true)}>删除…</Button>}
      </div>}
    </header>
    {!writable && hub.issue && <p className="wf-muted" role="note">{hub.issue}</p>}
    {workflow?.derivedFrom && <p className="wf-muted">派生自 <code>{workflow.derivedFrom}</code></p>}
    {install && <ul className="wf-installed" aria-label="安装"><li>
      <span>所有项目</span><small className="wf-badge" data-tone="green">已安装 v{install.version}</small>
      {install.latest > install.version && !deleted && <small className="wf-badge" data-tone="amber">有新版本 v{install.latest}</small>}
    </li></ul>}
    {current.error ? <EmptyState tone="alert" actions={<Button onClick={() => setRevision(value => value + 1)}>重试</Button>}>
      无法读取公共工作流：{current.error}</EmptyState>
      : !detail ? <p className="wf-muted" role="status">正在读取公共工作流…</p> : <>
        <LaneBody lane={detail.lane} texts={detail.texts} definitions={detail.definitions} skills={detail.skills} />
        <WorkflowHistory profile={hub.profile} name={name} versions={detail.workflow.versions} shown={shown}
          onClone={onClone} />
        {shown !== detail.workflow.latest && <Button size="small" onClick={() => setVersion(undefined)}>查看最新版本</Button>}
      </>}
    {deleting && workflow && <DeletePublic hub={hub} name={name} latest={workflow.latest} installed={Boolean(install)} onClose={() => setDeleting(false)}
      onDone={() => { setDeleting(false); setRevision(value => value + 1); onChanged?.(); }} />}
  </section>;
}

/** 删除公共工作流: a tombstone, confirmed by typing the name; closing it while it runs lets it finish (a toast says how). */
function DeletePublic({ hub, name, latest, installed, onClose, onDone }: {
  hub: HubView; name: string; latest: number; installed: boolean; onClose: () => void; onDone: () => void;
}) {
  const closed = useClosed();
  const [typed, setTyped] = useState('');
  const [state, setState] = useState<{ sending?: true; error?: string; detail?: string }>({});
  async function remove() {
    setState({ sending: true });
    try {
      await deletePublicWorkflow(hub.profile, name, typed);
      toast(`已删除公共工作流 ${name}`);
      if (!closed.current) onDone();
    } catch (error) {
      const words = writeRefused(error) ? `AIHub 拒绝删除 ${name}：${error.message}` : `无法确认 ${name} 是否已删除，请刷新核对：${errorText(error)}`;
      if (closed.current) toast(words, { tone: 'error' });
      else setState({ error: words });
    }
  }
  return <Dialog title={`删除公共工作流 ${name}？`} size="small" onClose={onClose} onSubmit={() => { if (typed === name && !state.sending) void remove(); }}
    footer={<>
      <Button onClick={onClose}>取消</Button>
      <Button kind="danger" type="submit" disabled={typed !== name || Boolean(state.sending)}>{state.sending ? '正在删除…' : '删除'}</Button>
    </>}>
    <p>删除后它不再出现在 {hubName(hub)} 的工作流市场里：不能再安装、新工单不能再选它，名字也不会再被使用。</p>
    <p>它的 {latest} 个版本都保留，仍可查看和克隆；已钉住它的工单照常执行。{installed ? '它现在已安装，所有项目的新工单都不能再选它。' : ''}</p>
    <Field label={`输入 ${name} 确认`}><input aria-label="输入名字确认" value={typed} spellCheck={false} autoComplete="off" data-autofocus=""
      onChange={event => setTyped(event.target.value.trim())} /></Field>
    {state.error && <ErrorDetail detail={state.detail}>{state.error}</ErrorDetail>}
  </Dialog>;
}
