// The work-item display vocabulary the pages share: a step's and a status' one label, the status badge every page
// shows the same, a candidate's model line, a relative time — and the dispatch settings' types. The step view itself
// is the run ledger's (LiveRun); the per-step editor went with it (polyforge#572 ui#21).
import { terminalWorkItemStatuses, workItemStatuses } from '../../../../packages/contract/src/index.ts';
import { candidateName, candidateText } from '@polyforge/ui/kit/state';
import type { SettingsHarnessCatalogs } from '@polyforge/ui/kit/state';
import type { JobCandidate, JobDispatchChange, JobDispatchResult, JobDispatchView } from '../../../../packages/contract/src/index.ts';
import './work-step-preview.css';

// Lane step ids are project-neutral; an id without a label shows as is.
const stepLabels = new Map([
  ['build', '构建'], ['review', '审查'], ['sync', '同步'], ['verify', '验证'], ['verification', '验证'],
  ['publish', '发布 PR'], ['publish-pr', '发布 PR'], ['merge', '合并'], ['fix', '修复'], ['evidence', '证据'],
  ['collect', '收集'], ['repair', '修复'], ['revert', '回退'], ['full-gate', '完整门禁'], ['close', '收尾'],
  ['release', '发布版本'], ['deploy', '部署'], ['verify-children', '核对子工单'],
]);
export const stepLabel = (name: string) => stepLabels.get(name) ?? name;

// The one label of every status the pages show: a work item's (@polyforge/contract's table), a step's and a workflow's
// (pf and the AIHub; a workflow parked on its owner shows as the work item does, 搁置) and a task's (pf's running,
// completed, capped, failed, interrupted). A job waiting on this host's queue is 排队中.
const statuses = new Map<string, string>([
  ...workItemStatuses.map(s => [s.value, s.label] as [string, string]),
  ['pending', '待执行'], ['queued', '排队中'], ['in_progress', '运行中'], ['completed', '已完成'], ['blocked', '搁置'],
  ['failed_gate', '门禁失败'], ['skipped', '已跳过'], ['cancelled', '已取消'],
  ['capped', '已达上限'], ['interrupted', '已中断'],
]);
export const statusLabel = (status: string) => statuses.get(status) ?? (status || '未知');
/** A work item that has ended: it runs no more. */
export const endedStatus = (status: string) => terminalWorkItemStatuses.includes(status) || ['completed', 'cancelled'].includes(status);

const relative = new Intl.RelativeTimeFormat('zh-CN', { numeric: 'auto' });
const day = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' });

/** `claude:claude-opus-5-5:high` → `claude-opus-5-5 · Claude Code · 思考 高`; with the host's catalogs, the model's name too. */
export const candidateLabel = (value: string, catalogs?: SettingsHarnessCatalogs) => candidateText(candidateName(value, catalogs));

export function relativeTime(at: string, now = Date.now()): string {
  const seconds = (Date.parse(at) - now) / 1000;
  const size = Math.abs(seconds);
  if (size < 45) return '刚刚';
  if (size < 3600) return relative.format(Math.round(seconds / 60), 'minute');
  if (size < 86_400) return relative.format(Math.round(seconds / 3600), 'hour');
  if (size < 30 * 86_400) return relative.format(Math.round(seconds / 86_400), 'day');
  return day.format(new Date(at));
}

/** A work item's, a step's or a task's status as its badge: one look and one set of colours on every page (dev.30 CU3). */
export function WorkStatus({ value }: { value: string }) {
  return <span className="work-status" data-status={value}>{statusLabel(value)}</span>;
}

export type DispatchClient = {
  /** Identity of the work item the client reads and writes. */
  key: string;
  view(signal: AbortSignal): Promise<JobDispatchView>;
  save(step: string, change: JobDispatchChange): Promise<JobDispatchResult>;
};

/** One catalog model as the model part of a pf candidate, with the efforts the catalog reports for it. */
type DispatchModel = { model: string; label: string; efforts: readonly string[] };
export type DispatchModels = {
  /** The catalog per harness, once read. */
  models?: Partial<Record<JobCandidate['harness'], readonly DispatchModel[]>>;
  /** The host's catalogs as read, which name a candidate's model (candidateLabel). */
  catalogs?: SettingsHarnessCatalogs;
  loading: boolean;
  error?: string;
  /** The first editor that can change models asks for the catalog. */
  request: () => void;
};
