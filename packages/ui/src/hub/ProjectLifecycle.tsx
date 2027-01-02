import { useEffect, useState } from 'react';
import { errorText } from '@polyforge/contract';
import type { ProjectRow, ProjectsIssue, ProjectWrite } from '@polyforge/contract';
import { HostError } from '../kit/host-login.ts';
import { Button, ConfirmActionDialog, ConfirmDialog, ErrorDetail, failureDetail, toast, useConfirmAction } from '../kit/ui/index.ts';
import { ScrollList, SettingBlock, SettingRow, SettingsSection } from '../kit/settings/layout.tsx';
import { useSettingsAction } from '../kit/settings/ui.tsx';

export function blockedWorkItems(error: unknown): string[] {
  if (!(error instanceof HostError) || !Array.isArray(error.body.work_items)) return [];
  return error.body.work_items.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

function summarizeTruncated(caught: unknown, blockers: readonly string[], verb: string): unknown {
  if (!blockers.length || !(caught instanceof HostError) || caught.message.length < 2000) return caught;
  return new HostError(`还有 ${blockers.length} 个未结束的工单，请先处理完再${verb}。`, {
    status: caught.status,
    code: caught.code,
    detail: caught.detail,
    outcome: caught.outcome,
    body: caught.body,
  });
}

function BlockerList({ items }: { items: readonly string[] }) {
  if (!items.length) return null;
  return <div className="pf-project-blockers" role="region" aria-label="未结束的工单">
    <p className="pf-project-blockers-head">未结束的工单（共 {items.length} 个）</p>
    <ul className="pf-project-blockers-list">
      {items.map(id => <li key={id}><code>{id}</code></li>)}
    </ul>
  </div>;
}

export function ProjectLifecycle({ profile, project, canManage, onWrite, onDeleted }: {
  profile: string;
  project: ProjectRow;
  canManage: boolean;
  onWrite: (input: ProjectWrite) => Promise<void>;
  onDeleted: () => void;
}) {
  const deactivate = useConfirmAction();
  const remove = useConfirmAction();
  const restore = useSettingsAction();
  const [typed, setTyped] = useState('');
  const [deactivateBlockers, setDeactivateBlockers] = useState<string[]>([]);
  const [deleteBlockers, setDeleteBlockers] = useState<string[]>([]);
  const deactivated = project.status === 'deactivated';

  useEffect(() => {
    if (deactivate.subject === undefined) setDeactivateBlockers([]);
  }, [deactivate.subject]);

  const openDeactivate = () => {
    setDeactivateBlockers([]);
    deactivate.ask(true);
  };
  const openRemove = () => {
    setTyped('');
    setDeleteBlockers([]);
    remove.ask(true);
  };
  const cancelRemove = () => {
    setTyped('');
    setDeleteBlockers([]);
    remove.cancel();
  };

  async function runDeactivate() {
    setDeactivateBlockers([]);
    try {
      await onWrite({ action: 'deactivate', profile, project: project.name });
    } catch (caught) {
      const blockers = blockedWorkItems(caught);
      setDeactivateBlockers(blockers);
      throw summarizeTruncated(caught, blockers, '停用');
    }
  }

  async function runDelete() {
    setDeleteBlockers([]);
    try {
      await onWrite({ action: 'delete', profile, project: project.name });
    } catch (caught) {
      const blockers = blockedWorkItems(caught);
      setDeleteBlockers(blockers);
      throw summarizeTruncated(caught, blockers, '删除');
    }
  }

  return <SettingsSection title="项目状态" className="pf-project-lifecycle">
    {canManage && (deactivated ? <SettingRow label="恢复项目" controlId="project-restore" help="恢复后可继续新建和运行工单。">
      <Button id="project-restore" size="small" kind="primary" disabled={restore.pending}
        onClick={() => void restore.run(async () => {
          await onWrite({ action: 'restore', profile, project: project.name });
          toast(`已恢复项目 ${project.name}。`);
        })}>
        {restore.pending ? '正在恢复…' : '恢复'}
      </Button>
    </SettingRow> : <SettingRow label="停用项目" controlId="project-deactivate"
      help="停用后不再接受新工单；工作空间绑定保留并标为已停用，已有工单和记忆只读保留。">
      <Button id="project-deactivate" size="small" onClick={openDeactivate}>停用</Button>
    </SettingRow>)}
    {canManage && deactivated && restore.error && <SettingBlock>
      <ErrorDetail className="pf-settings-error" detail={restore.detail}>{restore.error}</ErrorDetail>
    </SettingBlock>}
    {project.canDelete && <SettingRow label="删除项目" controlId="project-delete"
      help="数据保留，管理员随时可以恢复；本机工作空间绑定会一起取消，本地文件不动。">
      <Button id="project-delete" size="small" kind="danger" onClick={openRemove}>删除</Button>
    </SettingRow>}
    <ConfirmActionDialog action={deactivate} title={`停用项目 ${project.name}？`} confirmLabel="停用"
      result={`已停用项目 ${project.name}。`}
      onConfirm={runDeactivate}
      more={deactivateBlockers.length > 0 ? <BlockerList items={deactivateBlockers} /> : undefined}
      points={[
        '工作空间绑定保留，并标为「已停用」。',
        '已有工单和记忆保持只读，不再接受新工单。',
        '随时可以恢复此项目。',
      ]} />
    {remove.subject !== undefined && <ConfirmDialog
      title={`删除项目 ${project.name}？`}
      confirmLabel={remove.active === 'confirm' ? '正在删除…' : '删除'}
      danger
      busy={remove.active === 'confirm'}
      disabled={typed !== project.name || remove.busy}
      onCancel={cancelRemove}
      onConfirm={() => void remove.confirm(
        runDelete,
        { title: `删除项目 ${project.name}？`, confirmLabel: '删除', result: `已删除项目 ${project.name}。`, done: onDeleted },
      )}
      message={<div className="desktop-confirm">
        <ul className="desktop-confirm-points">
          <li>数据保留，可以恢复。</li>
          <li>本机工作空间绑定会一起取消，本地文件不动。</li>
          <li>有未结束的工单时不能删除。</li>
        </ul>
        <label className="pf-project-delete-confirm">
          <span>输入项目名 <code>{project.name}</code> 以确认删除</span>
          <input className="pf-set-input" aria-label="确认项目名" placeholder={project.name} value={typed}
            autoComplete="off" spellCheck={false} disabled={remove.busy}
            onChange={event => setTyped(event.target.value)} />
        </label>
        {remove.failure && <ErrorDetail className="desktop-confirm-error" detail={remove.failure.detail}>
          {remove.failure.message}
        </ErrorDetail>}
        {deleteBlockers.length > 0 && <BlockerList items={deleteBlockers} />}
      </div>} />}
  </SettingsSection>;
}

export function DeletedProjectsSection({ projects = [], issue, onRestore }: {
  projects?: readonly ProjectRow[];
  issue?: ProjectsIssue;
  onRestore: (project: string) => Promise<void>;
}) {
  const [busy, setBusy] = useState<string>();
  const [failure, setFailure] = useState<{ message: string; detail: string }>();
  if (!issue && !projects.length) return null;
  async function restore(name: string) {
    if (busy) return;
    setBusy(name);
    setFailure(undefined);
    try {
      await onRestore(name);
      toast(`已恢复项目 ${name}。`);
    } catch (caught) {
      setFailure({ message: errorText(caught), detail: failureDetail(caught) });
    } finally {
      setBusy(undefined);
    }
  }
  return <SettingsSection title="已删除的项目" className="pf-projects-deleted">
    {issue && <SettingBlock>
      <ErrorDetail role="status" className="pf-settings-error" detail={issue.detail}>{issue.error}</ErrorDetail>
    </SettingBlock>}
    {projects.length > 0 && <ScrollList>
      <ul className="pf-set-list" aria-label="已删除的项目列表">
        {projects.map(row => <li key={row.id || row.name} aria-label={row.name}>
          <SettingRow label={row.name}>
            <Button size="small" disabled={busy !== undefined} onClick={() => void restore(row.name)}>
              {busy === row.name ? '正在恢复…' : '恢复'}
            </Button>
          </SettingRow>
        </li>)}
      </ul>
    </ScrollList>}
    {failure && <SettingBlock>
      <ErrorDetail className="pf-settings-error" detail={failure.detail}>{failure.message}</ErrorDetail>
    </SettingBlock>}
  </SettingsSection>;
}
