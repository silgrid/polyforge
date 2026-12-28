// The run panels (ui/execution) receive these as props (WorkLabels) from the desktop's composition: the packages cannot
// import each other.
import { candidateName, candidateText } from '@polyforge/ui/kit/state';
import { relativeTime as formattedRelativeTime } from '../kit/session-time.ts';
import type { SettingsHarnessCatalogs } from '@polyforge/ui/kit/state';
import { sessionLane, terminalWorkItemStatuses, workItemDisplayStatuses, workItemStatuses } from '@polyforge/contract';
import './labels.css';

// Lane step ids are project-neutral; an id without a label shows as is.
const stepLabels = new Map([
  ['build', '构建'], ['review', '审查'], ['sync', '同步'], ['verify', '验证'], ['verification', '验证'],
  ['publish', '发布 PR'], ['publish-pr', '发布 PR'], ['merge', '合并'], ['fix', '修复'], ['evidence', '证据'],
  ['collect', '收集'], ['repair', '修复'], ['revert', '回退'], ['full-gate', '完整门禁'], ['dev-release', '发开发版'], ['close', '收尾'],
  ['release', '发布版本'], ['deploy', '部署'], ['verify-children', '核对子工单'],
  // No lane's step: a session works the ticket by hand.
  [sessionLane, '会话在做'],
]);
export const stepLabel = (name: string) => stepLabels.get(name) ?? name;

// Work items' display statuses, the AIHub's own (a workflow parked on its owner shows 搁置), a step's and a task's.
const statuses = new Map<string, string>([
  ...workItemStatuses.map(s => [s.value, s.label] as [string, string]),
  ...workItemDisplayStatuses.map(s => [s.value, s.label] as [string, string]),
  ['pending', '待执行'], ['in_progress', '运行中'], ['completed', '已完成'], ['blocked', '搁置'],
  ['failed_gate', '门禁失败'], ['skipped', '已跳过'], ['cancelled', '已取消'],
  ['capped', '已达上限'], ['interrupted', '已中断'],
]);
export const statusLabel = (status: string) => statuses.get(status) ?? (status || '未知');
export const endedStatus = (status: string) => terminalWorkItemStatuses.includes(status) || ['completed', 'cancelled'].includes(status);

/** `claude:claude-opus-5-5:high` → `claude-opus-5-5 · Claude Code · 思考 高`; with the catalogs, the model's name too. */
export const candidateLabel = (value: string, catalogs?: SettingsHarnessCatalogs) => candidateText(candidateName(value, catalogs));

export const relativeTime = (at: string, now = Date.now()) => formattedRelativeTime(Date.parse(at), now, 'page');

export function WorkStatus({ value }: { value: string }) {
  return <span className="work-status" data-status={value}>{statusLabel(value)}</span>;
}
