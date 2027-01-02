import type { ProjectRow, ProjectWrite } from '@polyforge/contract';
import { Button, ConfirmActionDialog, ErrorDetail, toast, useConfirmAction } from '../kit/ui/index.ts';
import { SettingBlock, SettingRow, SettingsSection } from '../kit/settings/layout.tsx';
import { useSettingsAction } from '../kit/settings/ui.tsx';

export function ProjectLifecycle({ profile, project, onWrite }: {
  profile: string;
  project: ProjectRow;
  onWrite: (input: ProjectWrite) => Promise<void>;
}) {
  const deactivate = useConfirmAction();
  const restore = useSettingsAction();
  const deactivated = project.status === 'deactivated';

  return <SettingsSection title="项目状态" className="pf-project-lifecycle">
    {deactivated ? <SettingRow label="恢复项目" controlId="project-restore" help="恢复后可继续新建和运行工单。">
      <Button id="project-restore" size="small" kind="primary" disabled={restore.pending}
        onClick={() => void restore.run(async () => {
          await onWrite({ action: 'restore', profile, project: project.name });
          toast(`已恢复项目 ${project.name}。`);
        })}>
        {restore.pending ? '正在恢复…' : '恢复'}
      </Button>
    </SettingRow> : <SettingRow label="停用项目" controlId="project-deactivate"
      help="停用后不再接受新工单；工作空间绑定保留并标为已停用，已有工单和记忆只读保留。">
      <Button id="project-deactivate" size="small" onClick={() => deactivate.ask(true)}>停用</Button>
    </SettingRow>}
    {deactivated && restore.error && <SettingBlock>
      <ErrorDetail className="pf-settings-error" detail={restore.detail}>{restore.error}</ErrorDetail>
    </SettingBlock>}
    <ConfirmActionDialog action={deactivate} title={`停用项目 ${project.name}？`} confirmLabel="停用"
      result={`已停用项目 ${project.name}。`}
      onConfirm={() => onWrite({ action: 'deactivate', profile, project: project.name })}
      points={[
        '工作空间绑定保留，并标为「已停用」。',
        '已有工单和记忆保持只读，不再接受新工单。',
        '随时可以恢复此项目。',
      ]} />
  </SettingsSection>;
}
