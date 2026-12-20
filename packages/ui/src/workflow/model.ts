import { errorText, HttpError, type LaneEntry, type LaneFiles, type LaneHeader, type LaneStep } from '@polyforge/contract';
import type { WorkflowModels } from './types.ts';
export const RUNS: readonly LaneStep['run'][] = ['session', 'tool:sync', 'tool:publish', 'tool:merge'];
export function versionText(value: string | undefined) {
  if (!value) return '版本未知'; return /^\d+$/.test(value) ? `v${value}` : value;
}
export type VersionRecord = { label: string; hash: string };
const hashHex = (value: string) => value.replace(/^sha256:/i, '').toLowerCase();
export const shortHash = (value: string) => hashHex(value).slice(0, 12);
/** The latest version record carrying a content hash, matching a full hash or its 12-hex prefix. */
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
/** One row per content hash, in order of its latest record, so a repeated hash shows its latest version number. */
export function latestVersionRows<T extends VersionRecord>(versions: readonly T[]): T[] {
  const last = new Map<string, number>();
  versions.forEach((version, index) => last.set(hashHex(version.hash), index));
  return versions.filter((version, index) => last.get(hashHex(version.hash)) === index);
}
/** An analysis version key as a version number when its hash is in the lane's versions, else its short hash. */
export function versionKeyLabel(key: string, versions: readonly VersionRecord[]): string {
  const match = /^(?:[a-z][a-z0-9_-]*:)?([0-9a-f]{12,64})$/i.exec(key);
  if (!match) return key;
  const hex = match[1]!.toLowerCase();
  const label = versionLabelForHash(versions, hex.slice(0, 12));
  return label ?? `sha256:${shortHash(hex)}`;
}
export function laneBodyText(md: string) {
  const match = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(md);
  return match ? md.slice(match[0].length) : md;
}
export function laneBody(files: LaneFiles) {
  return laneBodyText(files['LANE.md'] ?? '');
}
export function briefFiles(files: LaneFiles): LaneFiles {
  const out: LaneFiles = {};
  for (const [path, content] of Object.entries(files)) if (path !== 'LANE.md') out[path] = content;
  return out;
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
  return /待完成保存|冲突|变化|changed|conflict|409/i.test(errorText(error));
}
/** Built-in when flagged built-in or read-only, or, without the built-in flag, installed from the factory. */
export const isBuiltin = (entry: Pick<LaneEntry, 'builtin' | 'readonly' | 'source'>) =>
  entry.builtin === true || entry.readonly === true || (entry.builtin === undefined && entry.source === 'factory');
export const runText: Record<LaneStep['run'], string> = { session: '会话', 'tool:sync': '工具 · 同步', 'tool:publish': '工具 · 发布', 'tool:merge': '工具 · 合入' };
export const stepUsesSession = (step: LaneStep) => step.run === 'session' || (step.run === 'tool:sync' && !!step.brief);
export type StepModel = { kind: 'tool' } | { kind: 'unset' } | { kind: 'unknown'; text: string } | { kind: 'models'; source: string; models: readonly string[] };
export function stepModel(step: LaneStep, models?: WorkflowModels): StepModel {
  if (!stepUsesSession(step)) return { kind: 'tool' };
  if (!models) return { kind: 'unknown', text: '模型链未知（未提供模型配置）' };
  if (models.error) return { kind: 'unknown', text: `未知（${models.error}）` };
  const own = models.steps?.[step.id];
  if (own?.length) return { kind: 'models', source: '步骤设置', models: own };
  if (models.project?.length) return { kind: 'models', source: '项目默认', models: models.project };
  if (models.host.length) return { kind: 'models', source: '主机默认', models: models.host };
  return { kind: 'unset' };
}
export function modelLine(step: LaneStep, models?: WorkflowModels) {
  const found = stepModel(step, models);
  if (found.kind === 'tool') return '工具步骤不调用模型';
  if (found.kind === 'unset') return '未配置模型';
  if (found.kind === 'unknown') return found.text;
  return `模型链：${found.models.join(' → ')}（${found.source}）`;
}
export type ContentDiff = { name?: string; summary?: string; header: LaneHeader; body?: string; files: LaneFiles };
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
const stepInfo = (step: LaneStep) => {
  const parts = [`执行 ${runText[step.run]}`]; if (step.budget) parts.push(`时限 ${step.budget}`); if (step.back?.length) parts.push(`返工 ${step.back.join('、')}`); if (step.brief) parts.push(`说明路径 ${step.brief}`);
  const extra: Record<string, unknown> = { ...step }; for (const key of ['id', 'run', 'budget', 'back', 'brief']) delete extra[key]; for (const [key, value] of Object.entries(extra)) parts.push(`${key} ${text(value)}`); return parts.join('；');
};
export function diffContent(before: ContentDiff, after: ContentDiff): string[] {
  const lines: string[] = [], oldSteps = new Map(before.header.steps.map(step => [step.id, step])), newSteps = new Map(after.header.steps.map(step => [step.id, step]));
  if (before.name !== after.name) lines.push(`名称：${before.name || '未命名'} → ${after.name || '未命名'}`); if (before.summary !== after.summary) lines.push(`说明：${before.summary || '（空）'} → ${after.summary || '（空）'}`);
  for (const [id, step] of newSteps) {
    const prev = oldSteps.get(id);
    if (!prev) { lines.push(`新增步骤 ${id || '未命名'}：${stepInfo(step)}`); continue; }
    const parts: string[] = [], left: Record<string, unknown> = { ...prev }, right: Record<string, unknown> = { ...step };
    if (prev.run !== step.run) parts.push(`执行 ${runText[prev.run]} → ${runText[step.run]}`);
    if ((prev.budget ?? '') !== (step.budget ?? '')) parts.push(`时限 ${prev.budget || '主机默认'} → ${step.budget || '主机默认'}`);
    if ((prev.back ?? []).join(',') !== (step.back ?? []).join(',')) parts.push(`返工 ${prev.back?.join('、') || '无'} → ${step.back?.join('、') || '无'}`);
    if ((prev.brief ?? '') !== (step.brief ?? '')) parts.push(`说明路径 ${prev.brief || '无'} → ${step.brief || '无'}`);
    for (const key of ['id', 'run', 'budget', 'back', 'brief']) { delete left[key]; delete right[key]; }
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) if (JSON.stringify(left[key]) !== JSON.stringify(right[key])) parts.push(`${key} ${text(left[key])} → ${text(right[key])}`);
    if (parts.length) lines.push(`修改步骤 ${id || '未命名'}：${parts.join('；')}`);
  }
  for (const [id, prev] of oldSteps) if (!newSteps.has(id)) lines.push(`移除步骤 ${id || '未命名'}：${stepInfo(prev)}`);
  if (before.header.steps.map(step => step.id).join('\n') !== after.header.steps.map(step => step.id).join('\n') && oldSteps.size === newSteps.size
    && !lines.some(line => line.startsWith('新增步骤') || line.startsWith('移除步骤'))) lines.push('调整步骤顺序');
  const oldRest: Record<string, unknown> = { ...before.header }, newRest: Record<string, unknown> = { ...after.header };
  for (const key of ['steps', 'lane', 'format', 'summary']) { delete oldRest[key]; delete newRest[key]; }
  for (const key of new Set([...Object.keys(oldRest), ...Object.keys(newRest)])) if (JSON.stringify(oldRest[key]) !== JSON.stringify(newRest[key])) lines.push(`高级参数 ${key}：${text(oldRest[key])} → ${text(newRest[key])}`);
  for (const path of new Set([...Object.keys(before.files), ...Object.keys(after.files)])) {
    if (!(path in before.files)) { lines.push(`新增说明 ${path}`); lines.push(...lineDiff(`说明 ${path}`, '', after.files[path])); }
    else if (!(path in after.files)) lines.push(`移除说明 ${path}`); else lines.push(...lineDiff(`说明 ${path}`, before.files[path], after.files[path]));
  }
  lines.push(...lineDiff('正文', before.body ?? '', after.body ?? ''));
  return lines.length ? lines : ['与当前内容没有内容差异'];
}
