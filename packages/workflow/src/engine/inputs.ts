import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LaneActionMeta, LaneStep } from '@polyforge/contract';
import { ERROR_CODES } from '@polyforge/contract/host';
import { PfError } from '@polyforge/kernel';
import { parseInputSource } from '../model/header.ts';
import { lastRound, type LedgerEntry, type Run, type StepStarted } from '../model/run.ts';
import { checkKey, hasFile, isFresh, oweParts, owesOf } from './check.ts';
import { commandText } from './done.ts';
import { evidence, handoffs, passed, type Stamp, type VersionMark } from './records.ts';
import type { RunParts, StepSettings } from './step.ts';

export type InputFacts = {
  run: Run;
  ledger: readonly LedgerEntry[];
  dir: string;
  actions: Readonly<Record<string, LaneActionMeta>>;
};

type InputSource = { ledger(runId: string): LedgerEntry[]; actionMeta(): InputFacts['actions'] };

export const inputFacts = (guard: InputSource, run: Run, dir: string): InputFacts =>
  ({ run, ledger: guard.ledger(run.wi), dir, actions: guard.actionMeta() });

export function resolveInputs(
  { run, ledger, dir, actions }: InputFacts,
  spec: LaneStep | undefined,
  params: Readonly<Record<string, string>>,
): Record<string, string> | undefined {
  if (!spec?.inputs) return undefined;
  const resolved: Record<string, string> = {};
  const missing: string[] = [];
  const allHandoffs = handoffs(dir);
  for (const [key, raw] of Object.entries(spec.inputs)) {
    const parsed = parseInputSource(raw);
    if (!parsed) {
      missing.push(`${key} 写法不对`);
      continue;
    }
    if (parsed.kind === 'param') {
      const value = params[parsed.name];
      if (value !== undefined && value !== '') resolved[key] = value;
      else if (!parsed.optional) missing.push(`${key}（缺少参数 ${parsed.name}）`);
    } else if (parsed.kind === 'handoff') {
      const skipped = Boolean((run.settings as StepSettings).step?.[parsed.step]?.skip);
      if (skipped) {
        if (!parsed.optional) missing.push(`${key}（步骤 ${parsed.step} 已跳过）`);
        continue;
      }
      const round = lastRound(run.wi, ledger, id => id === parsed.step, actions);
      const handed = round > 0 ? allHandoffs.findLast(row => row.step === parsed.step && row.round === round) : undefined;
      const value = handed?.status === 'done' ? handed.header[parsed.field] : undefined;
      if (value !== undefined && value !== '') {
        resolved[key] = value;
      } else if (!parsed.optional) {
        const why = !round ? `步骤 ${parsed.step} 还没跑过`
          : !handed ? `步骤 ${parsed.step} 最后一轮没有交接`
          : handed.status !== 'done' ? `步骤 ${parsed.step} 最后一轮交接是 ${handed.status}`
          : `步骤 ${parsed.step} 最后一轮交接没写 ${parsed.field}`;
        missing.push(`${key}（${why}）`);
      }
    } else {
      const full = join(dir, parsed.path);
      if (existsSync(full)) resolved[key] = full;
      else if (!parsed.optional) missing.push(`${key}（没有文件 ${parsed.path}）`);
    }
  }
  if (missing.length) {
    throw new PfError(ERROR_CODES.ErrDaemonConflict, `步骤 ${spec.id} 缺少输入：${missing.join('；')}`);
  }
  return resolved;
}

export function formatInputs(spec: LaneStep | undefined, values: Record<string, string> | undefined): string | undefined {
  if (!spec?.inputs || !values) return undefined;
  const entries = Object.keys(spec.inputs);
  if (!entries.length) return undefined;
  const lines = entries.map(key => `- ${key}：${values[key] ?? '（无）'}`);
  return `这一步的输入：\n${lines.join('\n')}`;
}

export function stepStartedChange(
  step: string,
  session: string,
  model?: string,
  inputs?: Record<string, string>,
): StepStarted {
  return {
    kind: 'step.started',
    step,
    session,
    ...(model && { model }),
    ...(inputs && { inputs }),
  };
}

export function formatStepBrief(input: {
  runId: string;
  step: string;
  round: number;
  cwd: string;
  lane: string;
  spec: LaneStep;
  params: readonly [string, string][];
  opening: string;
  beforeTurn: string;
  background: readonly (string | undefined)[];
  ruleText?: string;
  context?: string;
  wakeFrom?: string;
  language?: string;
  inputs?: Record<string, string>;
}): string {
  const read = (name: string) => readFileSync(join(input.lane, name), 'utf8');
  const brief = read(input.spec.brief!);
  const named = input.params.filter(([name]) => brief.includes(name));
  const paramText = named.length
    ? `这一步的参数，以它为准：\n${named.map(([name, value]) => `- $${name}：${value}`).join('\n')}`
    : undefined;
  const body = [
    `${input.runId} · ${input.step}@${input.round}`,
    input.opening,
    input.beforeTurn,
    read('LANE.md'),
    brief,
    paramText,
    formatInputs(input.spec, input.inputs),
    ...input.background,
    input.ruleText,
    `Handoffs: ${join(input.cwd, 'handoff.md')}`,
    input.context,
  ].filter(Boolean).join('\n\n');
  const lang = input.language
    ? (input.language === 'zh' ? 'Language: Simplified Chinese (zh-CN).' : 'Language: English.')
    : undefined;
  const head = [
    input.wakeFrom && `还没正式轮到你，是 ${input.wakeFrom} 的消息叫醒了你。`,
    lang,
  ].filter(Boolean).join('\n\n');
  return head ? `${head}\n\n${body}` : body;
}

export type ScriptOweOptions = {
  current?: VersionMark;
  rowVersion?: RunParts['rowVersion'];
  checkOwe?: RunParts['checkOwe'];
};

export async function checkScriptOwes(
  run: Run,
  dir: string,
  spec: LaneStep | undefined,
  fields: Readonly<Record<string, string>>,
  opts: ScriptOweOptions = {},
): Promise<string[]> {
  if (!spec?.owes?.length) return [];
  const current = opts.current ?? {};
  const versionOf = (row: Stamp) => opts.rowVersion?.(row) ?? row.version;
  const missing: string[] = [];
  for (const owe of owesOf(spec)) {
    const { kind, name } = oweParts(owe);
    if (kind === 'file') {
      if (!hasFile(dir, name)) missing.push(`缺 ${owe}：没有这个文件`);
    } else if (kind === 'handoff') {
      const value = fields[name];
      const pass = spec.fields?.[name]?.pass;
      if (!value) missing.push(`缺 ${owe}：没写 ${name}`);
      else if (pass && !pass.includes(value)) missing.push(`缺 ${owe}：${name} 是 ${value}，不算通过`);
    } else if (kind === 'evidence') {
      const selected = evidence(dir, { step: run.step, label: name }).filter(row => row.round === run.round);
      const valid = selected.filter(row => isFresh(current.version, versionOf(row)));
      const custom = await opts.checkOwe?.({ run, dir, step: run.step, owe, kind, name, current, selected, valid });
      if (custom) {
        if (custom.status === 'stale') {
          missing.push(`缺 ${owe}：${custom.why ?? '证据已过期，版本已变动'}`);
          continue;
        }
        if (custom.status === 'missing') {
          missing.push(`缺 ${owe}：${custom.why ?? (selected.length ? '计划里的检查没有跑全' : '没有跑过')}`);
          continue;
        }
        if (!valid.length) continue;
      } else if (!selected.length) {
        if (name !== run.step) missing.push(`缺 ${owe}：没有跑过`);
        continue;
      } else if (!valid.length) {
        missing.push(`缺 ${owe}：证据已过期，版本已变动`);
        continue;
      }
      const latest = [...new Map(valid.map(row => [row.unit ? `unit ${row.unit}` : checkKey(row), row])).values()];
      const bad = latest.filter(row => !passed(row));
      if (bad.length) {
        const detail = bad.map(row => `${commandText(row.argv)} 没通过（退出码 ${row.exit}，证据 ${row.id}）`).join('；');
        missing.push(`缺 ${owe}：${detail}`);
      }
    }
  }
  return missing;
}
