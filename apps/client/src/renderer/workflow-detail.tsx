import { useEffect, useState } from 'react';
import { errorText } from '../shared/contract.ts';
import { dateMinute } from './format.ts';
import { Button, EmptyState } from './ui/index.ts';
import { readWorkflow } from './workflow-client.ts';
import type { WorkflowDetail as Detail, WorkflowRow } from './workflow-client.ts';
import { WorkflowDag } from './workflow-dag.tsx';
import { WorkflowHistory } from './workflow-history.tsx';
import type { DeletedRow } from './workflow-client.ts';
import { Findings, LaneBadges, LaneDocs, StepTable } from './workflow-parts.tsx';

type Read = { key: string; value?: Detail; error?: string };

/**
 * A published lane, read-only (WF design §2.3): its keys, the DAG, the step table and its documents. A built-in lane
 * offers 「复制为自定义」; a workspace lane 「编辑」 (a draft of it), 「删除」 and its history versions, each readable and a
 * rollback's source (`onRestored` opens the rollback draft). `onBack` returns to the list on a narrow page.
 */
export function WorkflowDetail({ row, workspace, onBack, onCopy, onEdit, onDelete, onRestored, draftOpen }: {
  row: WorkflowRow; workspace: string; onBack: () => void; onCopy?: () => void; onEdit?: () => void; onDelete?: () => void;
  onRestored?: (draftId: string) => void;
  /** A draft of this lane exists: 「编辑」 opens it. */
  draftOpen?: boolean;
}) {
  const key = JSON.stringify([row.source, row.name, workspace]);
  const [read, setRead] = useState<Read>({ key });
  const [revision, setRevision] = useState(0);
  const current = read.key === key ? read : { key };
  useEffect(() => {
    const controller = new AbortController();
    setRead(previous => previous.key === key ? previous : { key });
    readWorkflow(row.name, workspace, controller.signal).then(
      value => { if (!controller.signal.aborted) setRead({ key, value }); },
      error => { if (!controller.signal.aborted) setRead({ key, error: errorText(error) }); });
    return () => controller.abort();
  }, [key, revision]); // eslint-disable-line react-hooks/exhaustive-deps
  const lane = current.value?.lane;
  return <section className="wf-detail" aria-label="工作流详情">
    <button type="button" className="shell-button wf-link wf-detail-back" data-back-action onClick={onBack}>返回列表</button>
    <header className="wf-detail-head">
      <div>
        <h2 tabIndex={-1}>{row.name}</h2>
        <p>{row.source === 'builtin' ? '内置 · 只读' : `自定义${current.value?.version ? ` · v${current.value.version}` : ''} · 仅本主机`}
          {lane?.description || row.description ? ` · ${lane?.description || row.description}` : ''}</p>
      </div>
      <div className="wf-actions">
        {onCopy && <Button onClick={onCopy}>复制为自定义</Button>}
        {onEdit && <Button kind="primary" onClick={onEdit}>{draftOpen ? '继续编辑草稿' : '编辑'}</Button>}
        {onDelete && <Button kind="danger" onClick={onDelete}>删除</Button>}
      </div>
    </header>
    {row.shadowed && <p className="wf-error" role="alert">内置工作流里也有「{row.name}」：内置的优先，这个自定义工作流永远不会运行（WFC-122）。请复制为新名字。</p>}
    {current.error ? <EmptyState tone="alert" actions={<Button onClick={() => setRevision(value => value + 1)}>重试</Button>}>
      无法读取工作流：{current.error}</EmptyState>
      : !lane ? <p className="wf-muted" role="status">正在读取工作流…</p> : <>
        <LaneBadges lane={lane} />
        <h3>步骤图</h3>
        {lane.steps.length ? <>
          <WorkflowDag steps={lane.steps} landingLock={lane.landing_lock} label={`${lane.name} 步骤图`} />
          <h3>步骤</h3>
          <StepTable steps={lane.steps} />
        </> : <p className="wf-muted" role="status">pf 无法加载这个工作流，无法画出步骤图；错误见下方校验结果。</p>}
        <h3>校验</h3>
        <Findings items={lane.errors} label={`${lane.name} 校验结果`} />
        <Button size="small" onClick={() => setRevision(value => value + 1)}>重新校验</Button>
        {row.source === 'workspace' && <WorkflowHistory lane={row.name} workspace={workspace} current={current.value?.version ?? null}
          drafts={row.drafts.length} onRestored={onRestored} />}
        <h3>文档</h3>
        <LaneDocs texts={current.value?.texts ?? []} definitions={current.value?.definitions} skills={current.value?.skills} />
      </>}
  </section>;
}

/**
 * A custom lane this page deleted (WorkflowsView 已删除): its history, each version readable, and copied back from one as a
 * draft that publishes it again (`onRestored`; absent on a phone).
 */
export function DeletedWorkflow({ row, workspace, drafts, onBack, onRestored }: {
  row: DeletedRow; workspace: string; drafts: number; onBack: () => void; onRestored?: (draftId: string) => void;
}) {
  return <section className="wf-detail" aria-label="工作流详情">
    <button type="button" className="shell-button wf-link wf-detail-back" data-back-action onClick={onBack}>返回列表</button>
    <header className="wf-detail-head">
      <div>
        <h2 tabIndex={-1}>{row.name}</h2>
        <p>已删除 · 删除前是 v{row.version}{row.at ? ` · ${dateMinute(row.at)}` : ''}</p>
      </div>
    </header>
    <p className="wf-muted">工作空间里已没有这个工作流，删除前的内容和更早的版本都留在主机的历史里。{onRestored ? '选一个版本「复制回来」：用它新建草稿，审阅发布后它重新回到工作空间。' : ''}</p>
    <WorkflowHistory lane={row.name} workspace={workspace} current={null} drafts={drafts} deleted onRestored={onRestored} />
  </section>;
}
