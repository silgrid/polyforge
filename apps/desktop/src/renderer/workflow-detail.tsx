import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { usePhone } from '@polyforge/ui/kit/browser';
import { BackIcon } from '@polyforge/ui/kit/components';
import { errorText } from '../../../../packages/contract/src/index.ts';
import { connectionLost, writeRefused } from '@polyforge/ui/kit/browser';
import { Button, Dialog, EmptyState, ErrorDetail, toast, useClosed } from '@polyforge/ui/kit/components';
import { changeInstalled, readFactoryDiff, readWorkflow } from './workflow-client.ts';
import type { FileDiff, InstalledState, WorkflowDetail as Detail, WorkflowRow } from './workflow-client.ts';
import { WorkflowDag } from './workflow-dag.tsx';
import { DiffView, Findings, LaneBadges, LaneDocs, sharedDefinition, StepTable } from './workflow-parts.tsx';
import type { Lane } from './workflow-client.ts';
import { useAfterOutage } from '@polyforge/ui/kit/browser';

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

/** What each installed state says on the page. */
export const installedStateText: Record<InstalledState, string> = {
  factory: '出厂', modified: '已修改', update: '出厂版本有更新', user: '自建', retired: '已不随主机发布',
};

/**
 * A lane of the workspace's lane set, read-only (WF design §2.3): its keys, the DAG, the step table and its documents.
 * An installed lane (this host's, synced from its release; `writable`: the host runs installed lanes the page writes)
 * offers 「编辑」 (a draft under its name: saving replaces it), 「复制」, and by its state 「换成出厂版本」 (an edited
 * factory lane, its diff shown first), 「保留我的」 (a newer factory version waits beside the edit) or 「删除」 (the
 * owner's own lane, or one the release no longer ships; a shipped factory lane is never removed). A local lane (the
 * workspace's own `.polyforge/workflows/<lane>/`, kept by hand) offers 「复制为草稿」. `onBack` returns to the list on a
 * narrow page.
 */
export function WorkflowDetail({ row, workspace, writable, onBack, onCopy, onEdit, onChanged, onAnalyze }: {
  row: WorkflowRow; workspace: string; writable?: boolean; onBack: () => void; onCopy?: () => void;
  /** 编辑: a draft of this installed lane under its own name (absent on a phone). */
  onEdit?: () => void;
  /** An installed lane was restored, kept or removed (absent on a phone: nothing is written there). */
  onChanged?: (removed: boolean) => void;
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
  const state = row.state;
  const [changing, setChanging] = useState<'factory' | 'keep' | 'remove'>();
  const write = writable && onChanged;
  return <section className="wf-detail" aria-label="工作流详情">
    <header className="wf-detail-head">
      <div>
        <DetailTitle name={row.name} onBack={onBack}>
        <p>{local ? '本地 · 仅映射这个工作空间的主机可执行' : state ? `已安装 · ${installedStateText[state]}` : '已安装 · 只读'}
          {lane?.description || row.description ? ` · ${lane?.description || row.description}` : ''}</p>
        </DetailTitle>
      </div>
      <div className="wf-actions">
        {onAnalyze && <Button onClick={onAnalyze}>分析</Button>}
        {!local && writable && onEdit && <Button onClick={onEdit}>编辑</Button>}
        {onCopy && <Button onClick={onCopy}>{local ? '复制为草稿' : '复制'}</Button>}
        {write && (state === 'modified' || state === 'update') && <Button onClick={() => setChanging('factory')}>换成出厂版本…</Button>}
        {write && state === 'update' && <Button onClick={() => setChanging('keep')}>保留我的</Button>}
        {write && (state === 'user' || state === 'retired') && <Button kind="danger" onClick={() => setChanging('remove')}>删除…</Button>}
      </div>
    </header>
    {local && <p className="wf-muted" role="note">本地工作流请在工作空间里手工维护（<code>.polyforge/workflows/{row.name}/</code>），它随工作空间的仓库共享。
      编辑器不改写它：复制为草稿后保存，就成为这台主机上已安装的工作流。</p>}
    {state === 'update' && <p className="wf-notice" role="note">这条出厂工作流你改过，主机升级后带来了新的出厂版本：可以先看差异，再换成出厂版本或保留你的。</p>}
    {state === 'retired' && <p className="wf-muted" role="note">这条工作流已不随主机发布，主机保留着它；不再需要可以删除。</p>}
    {row.shadowed && <p className="wf-error" role="alert">已安装的工作流里也有「{row.name}」：已安装的优先，这个本地工作流永远不会运行（WFC-122）。请复制为新名字。</p>}
    {current.error ? <EmptyState tone="alert" actions={<Button onClick={() => setRevision(value => value + 1)}>重试</Button>}>
      无法读取工作流：{current.error}</EmptyState>
      : !lane ? <p className="wf-muted" role="status">正在读取工作流…</p>
        : <LaneBody lane={lane} texts={current.value?.texts ?? []} definitions={current.value?.definitions} skills={current.value?.skills}
          onRecheck={() => setRevision(value => value + 1)} />}
    {changing && write && <InstalledChange name={row.name} workspace={workspace} change={changing} onClose={() => setChanging(undefined)}
      onDone={() => { setChanging(undefined); onChanged(changing === 'remove'); setRevision(value => value + 1); }} />}
  </section>;
}

const changeTitles = { factory: '换成出厂版本', keep: '保留我的', remove: '删除工作流' } as const;

/**
 * One write on an installed lane, confirmed here: 换成出厂版本 shows the diff from the installed files to the factory
 * version first (the owner's edit is replaced); 保留我的 keeps the edit and stops offering this factory version; 删除
 * removes the owner's own lane (or one the release no longer ships). Closing it while the write runs lets it finish;
 * a toast then says how it ended.
 */
function InstalledChange({ name, workspace, change, onClose, onDone }: {
  name: string; workspace: string; change: 'factory' | 'keep' | 'remove'; onClose: () => void; onDone: () => void;
}) {
  const closed = useClosed();
  const [diff, setDiff] = useState<{ value?: FileDiff[]; error?: string }>({});
  const [state, setState] = useState<{ sending?: true; error?: string; detail?: string }>({});
  useEffect(() => {
    if (change !== 'factory') return;
    const controller = new AbortController();
    readFactoryDiff(name, workspace, controller.signal).then(value => { if (!controller.signal.aborted) setDiff({ value: value.diff }); },
      error => { if (!controller.signal.aborted) setDiff({ error: errorText(error) }); });
    return () => controller.abort();
  }, [name, workspace, change]);
  const done = { factory: `已把 ${name} 换成出厂版本`, keep: `已保留你改过的 ${name}`, remove: `已删除 ${name}` }[change];
  async function run() {
    setState({ sending: true });
    try {
      await changeInstalled(name, workspace, change);
      toast(done);
      if (!closed.current) onDone();
    } catch (error) {
      const words = writeRefused(error) ? `没有改动 ${name}：${error.message}` : `无法确认 ${name} 是否已改动，请刷新核对：${errorText(error)}`;
      if (closed.current) toast(words, { tone: 'error' });
      else setState({ error: words });
    }
  }
  return <Dialog title={`${changeTitles[change]}：${name}`} size={change === 'factory' ? 'large' : undefined} onClose={onClose} footer={<>
    <Button onClick={onClose}>取消</Button>
    <Button kind={change === 'remove' ? 'danger' : 'primary'} disabled={Boolean(state.sending) || (change === 'factory' && !diff.value)}
      onClick={() => void run()}>{state.sending ? '正在处理…' : changeTitles[change]}</Button>
  </>}>
    {change === 'factory' && <>
      <p>你改过的 {name} 会被出厂版本替换，改动不保留。之后新领的工单按出厂版本运行。</p>
      {diff.error ? <ErrorDetail>{`无法读取出厂差异：${diff.error}`}</ErrorDetail>
        : !diff.value ? <p className="wf-muted" role="status">正在读取出厂差异…</p>
          : <DiffView files={diff.value} label="与出厂版本的差异" />}
    </>}
    {change === 'keep' && <p>保留你改过的 {name}，不再提示这个出厂版本；以后再有新的出厂版本还会提示。</p>}
    {change === 'remove' && <p>删除这台主机上已安装的 {name}。绑定它、还没领取的工单会停在队列里，直到换一条工作流。</p>}
    {state.error && <ErrorDetail detail={state.detail}>{state.error}</ErrorDetail>}
  </Dialog>;
}
