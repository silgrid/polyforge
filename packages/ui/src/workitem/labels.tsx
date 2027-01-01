import { candidateName, candidateText } from '@polyforge/ui/models';
import { relativeTime as formattedRelativeTime } from '../kit/session-time.ts';
import type { SettingsHarnessCatalogs } from '@polyforge/ui/models';
import { sessionLane, terminalWorkItemStatuses, workItemDisplayStatuses, workItemStatuses } from '@polyforge/contract';
import './labels.css';

const stepLabels = new Map([
  ['build', '构建'], ['review', '审查'], ['sync', '同步'], ['verify', '验证'], ['verification', '验证'], ['diagnose', '诊断'],
  ['publish', '发布 PR'], ['publish-pr', '发布 PR'], ['merge', '合并'], ['fix', '修复'], ['evidence', '证据'],
  ['collect', '收集'], ['repair', '修复'], ['revert', '回退'], ['full-gate', '完整门禁'], ['dev-release', '发开发版'], ['close', '收尾'],
  ['release', '发布版本'], ['deploy', '部署'], ['verify-children', '核对子工单'],
  [sessionLane, '会话进行中'],
]);
export const stepLabel = (name: string) => stepLabels.get(name) ?? name;

const statuses = new Map<string, string>([
  ...workItemStatuses.map(s => [s.value, s.label] as [string, string]),
  ...workItemDisplayStatuses.map(s => [s.value, s.label] as [string, string]),
  ['pending', '待执行'], ['in_progress', '运行中'], ['waiting', '等你答复'], ['stopped', '已暂停'], ['completed', '已完成'], ['blocked', '出错搁置'],
  ['failed_gate', '门禁失败'], ['skipped', '已跳过'], ['cancelled', '已取消'],
  ['capped', '已达上限'], ['interrupted', '已中断'],
]);
export const statusLabel = (status: string) => statuses.get(status) ?? (status || '未知');
export const endedStatus = (status: string) => terminalWorkItemStatuses.includes(status) || ['completed', 'cancelled'].includes(status);

export const candidateLabel = (value: string, catalogs?: SettingsHarnessCatalogs) => candidateText(candidateName(value, catalogs));

export const relativeTime = (at: string, now = Date.now()) => formattedRelativeTime(Date.parse(at), now, 'page');

export function WorkStatus({ value }: { value: string; wi?: string }) {
  return <span className="pf-tag work-status" data-status={value}>{statusLabel(value)}</span>;
}
