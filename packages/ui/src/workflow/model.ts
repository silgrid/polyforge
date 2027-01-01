import {
  LANE_AGENT_FILE, TICKET_ACTIONS, TICKET_EVIDENCE, TICKET_LANE_FIELDS, errorText, scriptOf,
  type LaneActionMeta, type LaneAgent, type LaneFiles, type LaneHeader, type LaneOwe, type LaneRead, type LaneStep,
} from '@polyforge/contract';
import { oweKey, parseAgent, parseHeader, splitHead } from '@polyforge/workflow/model';
import { HttpError } from '../kit/requests/index.ts';
export function budgetText(budget: string | undefined): string {
  const value = budget?.trim();
  if (!value) return '';
  const parts: string[] = [];
  let at = 0;
  for (const match of value.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/g)) {
    if (match.index !== at) return value;
    const amount = match[1]!;
    const unit = match[2]!;
    parts.push(unit === 'h' ? `${amount} 小时` : unit === 'm' ? `${amount} 分钟` : unit === 's' ? `${amount} 秒` : `${amount} 毫秒`);
    at = match.index + match[0].length;
  }
  if (!at || at !== value.length) return value;
  if (parts.length > 1 && parts.at(-1)?.endsWith(' 分钟')) {
    parts[parts.length - 1] = parts.at(-1)!.replace(/ 分钟$/, ' 分');
  }
  return parts.join(' ');
}
export function versionText(value: string | undefined) {
  if (!value) return '版本未知'; return /^\d+$/.test(value) ? `v${value}` : value;
}
export function laneVersionName(builtin: boolean | undefined, label: string | undefined) {
  if (label === 'official') return '官方';
  return builtin ? `本地 ${versionText(label)}` : versionText(label);
}
export type VersionRecord = { label: string; hash: string };
const hashHex = (value: string) => value.replace(/^sha256:/i, '').toLowerCase();
export const shortHash = (value: string) => hashHex(value).slice(0, 12);
export function latestVersionForHash<T extends VersionRecord>(versions: readonly T[], hash: string): T | undefined {
  const target = hashHex(hash);
  for (let i = versions.length - 1; i >= 0; i--) {
    const current = hashHex(versions[i]!.hash);
    if (current === target || (target.length === 12 && current.startsWith(target))) return versions[i];
  }
  return undefined;
}
export function versionLabelForHash(versions: readonly VersionRecord[], hash: string): string | undefined {
  return latestVersionForHash(versions, hash)?.label;
}
export function versionKeyLabel(key: string, versions: readonly VersionRecord[]): string {
  const match = /^(?:[a-z][a-z0-9_-]*:)?([0-9a-f]{12,64})$/i.exec(key);
  if (!match) return key;
  const hex = match[1]!.toLowerCase();
  const label = versionLabelForHash(versions, hex.slice(0, 12));
  return label ?? `sha256:${shortHash(hex)}`;
}
export function laneBodyText(md: string) {
  return splitHead(md)?.body ?? md;
}
export function laneBody(files: LaneFiles) {
  return laneBodyText(files['LANE.md'] ?? '');
}
export function briefFiles(files: LaneFiles): LaneFiles {
  const out: LaneFiles = {};
  for (const [path, content] of Object.entries(files)) if (path !== 'LANE.md' && path !== LANE_AGENT_FILE) out[path] = content;
  return out;
}
export function workflowHasScripts(files: LaneFiles): boolean {
  const lane = files['LANE.md'];
  if (!lane) return false;
  try {
    return parseHeader(lane, undefined, TICKET_LANE_FIELDS).steps.some(step => Boolean(scriptOf(step)));
  } catch {
    return false;
  }
}
export function runningConflict(error: unknown): boolean {
  return error instanceof HttpError && error.status === 409 && (/running/i.test(String(error.payload.code ?? '')) || /running session|会话.*(?:运行|回复)/i.test(errorText(error)));
}
export function pendingSave(error: unknown): boolean {
  if (error instanceof HttpError) {
    if (error.status !== 409) return false;
    const code = error.payload.code;
    if (typeof code === 'string' && code !== 'lane-conflict') return false;
    return !runningConflict(error);
  }
  return false;
}
const actionNameOf = (run: string) => run.startsWith('tool:') ? run.slice('tool:'.length) : undefined;
export function runText(step: LaneStep, actions: Readonly<Record<string, LaneActionMeta>> = TICKET_ACTIONS): string {
  const script = scriptOf(step);
  if (script) return `脚本 · ${script.slice('scripts/'.length)}`;
  if (step.run === 'session') return '会话';
  const name = actionNameOf(step.run);
  return name ? `工具 · ${actions[name]?.label ?? name}` : step.run;
}
export function stepBriefNote(step: LaneStep, actions: Readonly<Record<string, LaneActionMeta>> = TICKET_ACTIONS): string | undefined {
  const name = actionNameOf(step.run);
  return name && step.brief ? actions[name]?.briefNote ?? '需要时开会话' : undefined;
}
export function stepHumanLabel(step?: LaneStep, actions: Readonly<Record<string, LaneActionMeta>> = TICKET_ACTIONS): string | undefined {
  const name = step ? actionNameOf(step.run) : undefined;
  return name ? actions[name]?.humanOption : undefined;
}
const ticketEvidence = new Set(TICKET_EVIDENCE.map(name => `evidence:${name}`));
function hasTicketEvidence(items?: readonly LaneOwe[]): boolean {
  return Boolean(items?.some(item => ticketEvidence.has(oweKey(item))));
}
export function isTicketLane(header: LaneHeader, ticketOnly?: boolean): boolean {
  if (ticketOnly !== undefined) return ticketOnly;
  if (header.branch || hasTicketEvidence(header.done)) return true;
  return header.steps.some(step =>
    Boolean(step.hub?.verbs.length)
    || (step.run.startsWith('tool:') && !scriptOf(step))
    || hasTicketEvidence(step.owes));
}
export { stepUsesSession } from '@polyforge/contract';
export type ContentDiff = { name?: string; summary?: string; header: LaneHeader; body?: string; agent?: string; files: LaneFiles };
export function contentDiff(content: Pick<LaneRead, 'header' | 'files'>): ContentDiff {
  return {
    name: content.header.lane,
    summary: content.header.summary,
    header: content.header,
    body: laneBody(content.files),
    agent: content.files[LANE_AGENT_FILE],
    files: briefFiles(content.files),
  };
}
export const agentAccess = { 'allow-all': '全部放行（默认）', look: '只看' } as const;
export const piDefault = 'Pi 默认模型';
const modelsText = (models?: readonly string[]) => {
  if (!models) return '跟随主机';
  return models.join('，再 ') || piDefault;
};
const text = (value: unknown) => value === undefined ? '未设置' : typeof value === 'string' ? value : JSON.stringify(value);
function lineDiff(label: string, before: string, after: string) {
  if (before === after) return [];
  const left = before.split('\n'), right = after.split('\n'), lines: string[] = [];
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    if (left[i] === right[i]) continue;
    if (left[i] && right[i]) lines.push(`${label} 第 ${i + 1} 行：${left[i]} → ${right[i]}`);
    else if (right[i]) lines.push(`${label} 新增第 ${i + 1} 行：${right[i]}`);
    else if (left[i]) lines.push(`${label} 删除第 ${i + 1} 行：${left[i]}`);
  }
  return lines;
}
const stepInfo = (step: LaneStep, backLabel: string) => {
  const parts = [`执行 ${runText(step)}`];
  if (step.budget) parts.push(`时限 ${budgetText(step.budget)}`);
  if (step.back?.length) parts.push(`${backLabel} ${step.back.join('、')}`);
  if (step.brief) parts.push(`说明路径 ${step.brief}`);
  const extra: Record<string, unknown> = { ...step };
  for (const key of ['id', 'run', 'budget', 'back', 'brief']) delete extra[key];
  for (const [key, value] of Object.entries(extra)) parts.push(`${key} ${text(value)}`);
  return parts.join('；');
};
function agentDiff(before = '', after = '') {
  const read = (md: string): LaneAgent => { try { return parseAgent(md); } catch { return { prompt: md }; } };
  const [old, now] = [read(before), read(after)];
  const change = (label: string, say: (agent: LaneAgent) => string) => say(old) === say(now) ? [] : [`启动智能体的${label}：${say(old)} → ${say(now)}`];
  return [...change('模型', ({ models }) => modelsText(models)), ...change('权限', ({ access }) => agentAccess[access ?? 'allow-all']),
    ...lineDiff('启动智能体的提示词', old.prompt, now.prompt)];
}
export function diffContent(
  before: ContentDiff,
  after: ContentDiff,
  ticket = isTicketLane(after.header) || isTicketLane(before.header),
): string[] {
  const backLabel = ticket ? '返工' : '退回';
  const lines: string[] = [];
  const oldSteps = new Map(before.header.steps.map(step => [step.id, step]));
  const newSteps = new Map(after.header.steps.map(step => [step.id, step]));
  if (before.name !== after.name) lines.push(`名称：${before.name || '未命名'} → ${after.name || '未命名'}`);
  if (before.summary !== after.summary) lines.push(`说明：${before.summary || '（空）'} → ${after.summary || '（空）'}`);
  for (const [id, step] of newSteps) {
    const prev = oldSteps.get(id);
    if (!prev) {
      lines.push(`新增步骤 ${id || '未命名'}：${stepInfo(step, backLabel)}`);
      continue;
    }
    const parts: string[] = [];
    const left: Record<string, unknown> = { ...prev };
    const right: Record<string, unknown> = { ...step };
    if (prev.run !== step.run) parts.push(`执行 ${runText(prev)} → ${runText(step)}`);
    if ((prev.budget ?? '') !== (step.budget ?? '')) {
      parts.push(`时限 ${budgetText(prev.budget) || '主机默认'} → ${budgetText(step.budget) || '主机默认'}`);
    }
    if ((prev.back ?? []).join(',') !== (step.back ?? []).join(',')) {
      parts.push(`${backLabel} ${prev.back?.join('、') || '无'} → ${step.back?.join('、') || '无'}`);
    }
    if ((prev.brief ?? '') !== (step.brief ?? '')) parts.push(`说明路径 ${prev.brief || '无'} → ${step.brief || '无'}`);
    for (const key of ['id', 'run', 'budget', 'back', 'brief']) {
      delete left[key];
      delete right[key];
    }
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
      if (JSON.stringify(left[key]) !== JSON.stringify(right[key])) parts.push(`${key} ${text(left[key])} → ${text(right[key])}`);
    }
    if (parts.length) lines.push(`修改步骤 ${id || '未命名'}：${parts.join('；')}`);
  }
  for (const [id, prev] of oldSteps) if (!newSteps.has(id)) lines.push(`移除步骤 ${id || '未命名'}：${stepInfo(prev, backLabel)}`);
  if (before.header.steps.map(step => step.id).join('\n') !== after.header.steps.map(step => step.id).join('\n') && oldSteps.size === newSteps.size
    && !lines.some(line => line.startsWith('新增步骤') || line.startsWith('移除步骤'))) lines.push('调整步骤顺序');
  const oldRest: Record<string, unknown> = { ...before.header }, newRest: Record<string, unknown> = { ...after.header };
  for (const key of ['steps', 'lane', 'format', 'summary']) { delete oldRest[key]; delete newRest[key]; }
  for (const key of new Set([...Object.keys(oldRest), ...Object.keys(newRest)])) if (JSON.stringify(oldRest[key]) !== JSON.stringify(newRest[key])) lines.push(`高级参数 ${key}：${text(oldRest[key])} → ${text(newRest[key])}`);
  for (const path of new Set([...Object.keys(before.files), ...Object.keys(after.files)])) {
    if (!(path in before.files)) { lines.push(`新增说明 ${path}`); lines.push(...lineDiff(`说明 ${path}`, '', after.files[path])); }
    else if (!(path in after.files)) lines.push(`移除说明 ${path}`); else lines.push(...lineDiff(`说明 ${path}`, before.files[path], after.files[path]));
  }
  lines.push(...agentDiff(before.agent, after.agent));
  lines.push(...lineDiff('正文', before.body ?? '', after.body ?? ''));
  return lines.length ? lines : ['与当前内容没有内容差异'];
}
