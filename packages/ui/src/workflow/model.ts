import {
  LANE_AGENT_FILE, TICKET_ACTIONS, TICKET_EVIDENCE, TICKET_LANE_FIELDS, linesBetween, scriptOf,
  type AgentTextChange, type LaneActionMeta, type LaneAgent, type LaneFiles, type LaneHeader, type LaneOwe, type LaneRead, type LaneStep,
} from '@polyforge/contract';
import { oweKey, parseAgent, parseHeader, splitHead } from '@polyforge/workflow/model';
export { parseHeader };
import { budgetText } from '../kit/format.ts';
import { HttpError } from '../kit/requests/index.ts';
export function versionText(value: string | undefined) {
  if (!value) return '版本未知'; return /^\d+$/.test(value) ? `v${value}` : value;
}
export function laneVersionName(builtin: boolean | undefined, label: string | undefined) {
  if (label === 'official') return '官方';
  return builtin ? `自定义 ${versionText(label)}` : versionText(label);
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
  return error instanceof HttpError && error.status === 409 && error.payload.code === 'lane-running';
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
export const agentAccess = { 'allow-all': '全部放行（默认）', look: '只读' } as const;
export const piDefault = 'Pi 默认模型';
const modelsText = (models?: readonly string[]) => {
  if (!models) return '跟随主机';
  return models.join('，再 ') || piDefault;
};
const standardStepKeys = new Set(['id', 'run', 'budget', 'back', 'brief', 'owes']);
const standardHeaderKeys = new Set(['steps', 'lane', 'format', 'summary']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function flatInline(value: unknown): string {
  if (Array.isArray(value)) return value.map(flatInline).join('、');
  if (isPlainRecord(value)) {
    return Object.keys(value)
      .sort()
      .filter(key => value[key] !== undefined)
      .map(key => `${key}=${flatInline(value[key])}`)
      .join('，');
  }
  return String(value);
}

function formatValueLines(prefix: string, value: unknown): string[] {
  if (value === undefined) return [];
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${prefix}：无`];
    return value.map(item => `${prefix}：${flatInline(item)}`);
  }
  if (isPlainRecord(value)) {
    const lines: string[] = [];
    for (const key of Object.keys(value).sort()) {
      lines.push(...formatValueLines(`${prefix}.${key}`, value[key]));
    }
    return lines;
  }
  return [`${prefix}：${String(value)}`];
}

function stepLines(step: LaneStep, backLabel: string): string {
  const lines = [`执行：${runText(step)}`];
  if (step.budget) lines.push(`时限：${budgetText(step.budget)}`);
  if (step.back?.length) lines.push(`${backLabel}：${step.back.join('、')}`);
  if (step.brief) lines.push(`说明路径：${step.brief}`);
  for (const item of step.owes ?? []) {
    lines.push(`要交：${oweKey(item)}`);
  }
  const extra = step as Record<string, unknown>;
  for (const key of Object.keys(extra).sort()) {
    if (standardStepKeys.has(key)) continue;
    lines.push(...formatValueLines(key, extra[key]));
  }
  return lines.join('\n');
}

function headerRestLines(header: LaneHeader): string {
  const lines: string[] = [];
  const raw = header as Record<string, unknown>;
  for (const key of Object.keys(raw).sort()) {
    if (standardHeaderKeys.has(key)) continue;
    const value = raw[key];
    if (key === 'done' && Array.isArray(value)) {
      for (const item of value as LaneOwe[]) {
        lines.push(`要交：${oweKey(item)}`);
      }
      continue;
    }
    lines.push(...formatValueLines(key, value));
  }
  return lines.join('\n');
}

function agentLines(md = ''): string {
  let agent: LaneAgent;
  try {
    agent = parseAgent(md);
  } catch {
    agent = { prompt: md };
  }
  const lines = [
    `模型：${modelsText(agent.models)}`,
    `权限：${agentAccess[agent.access ?? 'allow-all']}`,
  ];
  if (agent.prompt) lines.push(...agent.prompt.split('\n'));
  return lines.join('\n');
}

function pushChange(changes: AgentTextChange[], part: string, before: string | undefined, after: string | undefined) {
  const lines = linesBetween(before, after);
  if (lines.some(line => line.change)) changes.push({ part, lines });
}

export function workflowChanges(
  before: ContentDiff,
  after: ContentDiff,
  ticket = isTicketLane(after.header) || isTicketLane(before.header),
): AgentTextChange[] {
  const backLabel = ticket ? '返工' : '退回';
  const changes: AgentTextChange[] = [];
  pushChange(changes, '名称', before.name || '', after.name || '');
  pushChange(changes, '说明', before.summary || '', after.summary || '');
  pushChange(
    changes,
    '步骤顺序',
    before.header.steps.map(step => step.id).join('\n'),
    after.header.steps.map(step => step.id).join('\n'),
  );
  const oldSteps = new Map(before.header.steps.map(step => [step.id, step]));
  const newSteps = new Map(after.header.steps.map(step => [step.id, step]));
  for (const id of new Set([...newSteps.keys(), ...oldSteps.keys()])) {
    const prev = oldSteps.get(id);
    const next = newSteps.get(id);
    pushChange(
      changes,
      `步骤 ${id || '未命名'}`,
      prev ? stepLines(prev, backLabel) : '',
      next ? stepLines(next, backLabel) : '',
    );
  }
  pushChange(changes, '高级参数', headerRestLines(before.header), headerRestLines(after.header));
  pushChange(changes, '启动智能体', agentLines(before.agent), agentLines(after.agent));
  pushChange(changes, '正文', before.body ?? '', after.body ?? '');
  const filePaths = [...new Set([...Object.keys(before.files), ...Object.keys(after.files)])].sort();
  for (const path of filePaths) {
    const hadBefore = Object.hasOwn(before.files, path);
    const hasAfter = Object.hasOwn(after.files, path);
    if (!hadBefore && hasAfter && !after.files[path]) {
      changes.push({ part: `说明文件 ${path}`, lines: [{ change: 'add', text: '（空文件）' }] });
      continue;
    }
    if (hadBefore && !hasAfter && !before.files[path]) {
      changes.push({ part: `说明文件 ${path}`, lines: [{ change: 'remove', text: '（空文件）' }] });
      continue;
    }
    pushChange(changes, `说明文件 ${path}`, before.files[path] ?? '', after.files[path] ?? '');
  }
  return changes;
}
