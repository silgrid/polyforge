import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  LANE_TRIAL_PATHS, laneTrialWords, scriptOf,
  type LaneHeader, type LaneStep, type LaneTrial, type LaneTrialPath, type LaneTrialRow, type LaneTrialWords,
} from '@polyforge/contract';
import { ERROR_CODES } from '@polyforge/contract/host';
import { PfError } from '@polyforge/kernel';
import { oweKey } from '../model/header.ts';
import type { Run, ScriptEnd } from '../model/run.ts';
import { parseTrial, type TrialData, type TrialFlags, type TrialItem, type TrialSays, type TrialScript } from '../model/trial.ts';
import { check } from './check.ts';
import { checkDone } from './done.ts';
import { Guard } from './guard.ts';
import { checkScriptOwes } from './inputs.ts';
import { append, checkHandoff, handoff, stamp, type HandoffInput } from './records.ts';
import { freezeHeader } from './snapshot.ts';
import { Slots } from './slots.ts';
import type { RunParts } from './step.ts';
import { runDir } from './store.ts';
import { runWords } from './words.ts';

export const TRIAL_ID = 'trial';
const session = 'trial';

export type TrialStop = (kind: 'engine' | 'extra', ...why: string[]) => false;
export type TrialPasses = (action: () => Promise<unknown>) => Promise<boolean>;

export type TrialSession = Partial<Pick<
  RunParts,
  'stamp' | 'rowVersion' | 'checkOwe' | 'judge' | 'stale' | 'where' | 'owed' | 'words'
>> & {
  lane?: Record<string, unknown>;
  cwd?: string;
  evidenceExtra?: Record<string, unknown>;
  evidenceCommands?(run: Run, dir: string, step: string, label: string): Promise<{ argv: string[]; cwd: string }[] | undefined>;
  beforeWork?(step: LaneStep, says: TrialSays): Promise<void>;
  use?(step: LaneStep, says: TrialSays, tools: { row: LaneTrialRow; stop: TrialStop; passes: TrialPasses }): Promise<boolean>;
  readable?(line: string): string;
};

export type TrialParts = Pick<RunParts, 'checkFields' | 'fieldPass'> & {
  flags?: TrialFlags;
  words?: LaneTrialWords;
  reworkWord?: string;
  defaultField?(step: LaneStep, name: string): string;
  failing?(step: LaneStep, says: TrialSays): boolean;
  noFailWhy?: string;
  open?(root: string, dir: string, guard: Guard): Promise<TrialSession>;
};

type WalkContext = {
  dir: string;
  guard: Guard;
  state: TrialSession;
  parts: TrialParts;
  stop: TrialStop;
};

function defaultFieldValue(step: LaneStep, name: string): string {
  const rule = step.fields?.[name];
  return rule?.pass?.[0] ?? rule?.in?.[0] ?? 'trial';
}

function defaultFailing(step: LaneStep, { status, red, handoff }: TrialSays): boolean {
  if (status === 'fail' || !!red?.length) return true;
  return Object.entries(handoff ?? {}).some(([name, value]) => {
    const pass = step.fields?.[name]?.pass;
    return !!pass && !pass.includes(value);
  });
}

function putFile(root: string, path: string, text: string) {
  const file = join(root, path);
  mkdirSync(path.endsWith('/') ? file : dirname(file), { recursive: true });
  if (!path.endsWith('/')) writeFileSync(file, text);
}

function makeGuard(root: string) {
  return new Guard({
    root, hub: TRIAL_ID, bus: { publish() {} }, slots: new Slots({ job: 1, task: 1, heavy: 1 }),
    stepTimeoutMs: 3_600_000, stop: async () => {}, sessionMessages: () => [],
  }, {
    dir: runId => runDir(root, runId),
    apart: () => undefined,
  });
}

async function moveStep(header: LaneHeader, guard: Guard, step: LaneStep, reworkWord: string, stop: TrialStop): Promise<boolean> {
  const run = guard.get(TRIAL_ID);
  const at = (id: string) => header.steps.findIndex(s => s.id === id);
  const from = header.steps[at(run.step)];
  const backward = !!from && at(step.id) < at(from.id);
  if (backward && !from.back?.includes(step.id)) {
    return stop('extra', `流程图上没有这条${reworkWord}箭头：${from.id} 的 back 里没有 ${step.id}`);
  }
  const action = backward && step.run === 'session' ? 'rework' : 'next';
  const next = await guard.apply(TRIAL_ID, { kind: 'decision', action, target: step.id, why: TRIAL_ID }, run);
  return next.status === 'active' || stop('engine', `${reworkWord}超过 ${header.max_rework ?? 2} 次，引擎停下`);
}

async function workStep(ctx: WalkContext, step: LaneStep, says: TrialSays): Promise<boolean> {
  const { dir, guard, state, parts, stop } = ctx;
  const script = scriptOf(step);
  const started = script
    ? { kind: 'tool.started' as const, tool: 'script' as const, step: step.id }
    : { kind: 'step.started' as const, step: step.id, session };
  const run = await guard.apply(TRIAL_ID, started);
  await state.beforeWork?.(step, says);
  const now = await state.stamp?.(run) ?? {};
  const owed = (step.owes ?? []).map(oweKey).filter(key => !says.missing?.includes(key));
  const names = (kind: string) => owed.filter(key => key.startsWith(`${kind}:`)).map(key => key.slice(kind.length + 1));
  for (const file of names('file')) putFile(dir, file, file.endsWith('.json') ? '{}' : 'trial\n');
  const red = new Set(says.red ?? []);
  const recorded = new Set([...names('evidence'), ...red]);
  for (const label of recorded) {
    const planned = await state.evidenceCommands?.(run, dir, step.id, label);
    const commands = planned?.length ? planned : [{ argv: ['true'], cwd: state.cwd ?? dir }];
    const synthetic = Boolean(script && label === step.id && !planned?.length);
    for (const { argv, cwd } of commands) {
      const failed = red.has(label) || (script && label === step.id && Boolean(says.status));
      append(join(dir, 'evidence.jsonl'), {
        id: `${step.id}@${run.round}`,
        ...stamp(run, now),
        ...(!script && { session }),
        label,
        ...(synthetic && { synthetic: true }),
        ...state.evidenceExtra,
        argv,
        cwd,
        exit: failed ? 1 : 0,
        passed: !failed,
      });
    }
  }
  if (script && !recorded.has(step.id) && !says.missing?.includes(`evidence:${step.id}`)) {
    const failed = Boolean(says.status) || red.size > 0;
    append(join(dir, 'evidence.jsonl'), {
      id: `${step.id}@${run.round}`,
      ...stamp(run, now),
      label: step.id,
      synthetic: true,
      ...state.evidenceExtra,
      argv: ['true'],
      cwd: state.cwd ?? dir,
      exit: failed ? 1 : 0,
      passed: !failed,
    });
  }
  const fieldValue = parts.defaultField ?? defaultFieldValue;
  const fields = { ...Object.fromEntries(names('handoff').map(name => [name, fieldValue(step, name)])), ...says.handoff };
  const input: HandoffInput = { status: says.status ?? 'done', body: 'trial' };
  let read: Record<string, string>;
  try {
    read = checkHandoff(input, fields, step.fields);
    parts.checkFields?.(step, read);
  } catch (error) {
    if (!(error instanceof PfError)) throw error;
    const shown = Object.entries(fields).map(([key, value]) => `${key}: ${value}`).join('，');
    return stop('extra', `${step.id} 的交接不合格式：${error.detail}（${shown}）`);
  }
  const hand = (active: Run) => handoff(dir, active, now, input, read);
  if (script) {
    await guard.endTool(TRIAL_ID, run, active => {
      hand(active);
      const result: ScriptEnd = { status: input.status, exit: says.status ? 1 : 0, text: 'trial', fields: read, log: '', output: '' };
      return { kind: 'tool.done', tool: 'script', result };
    });
  } else {
    await guard.handoff(TRIAL_ID, session, async active => hand(active));
  }
  if (says.status) return true;
  const short = (await check(state, guard.get(TRIAL_ID), guard.ledger(TRIAL_ID), dir, step.id))
    .filter(({ status }) => status !== 'ok').map(({ owe }) => owe);
  if (short.length) return stop('extra', `${step.id} 少交了 ${short.join('、')}，启动智能体按手册会退回去补`);
  if (script) {
    const bad = await checkScriptOwes(guard.get(TRIAL_ID), dir, step, read, {
      current: now,
      rowVersion: state.rowVersion,
      checkOwe: state.checkOwe,
    });
    if (bad.length) return stop('engine', ...bad);
  }
  return true;
}

async function walk(
  header: LaneHeader,
  { items, end }: { items: TrialItem[]; end: 'done' | 'ask' | 'fail' },
  row: LaneTrialRow,
  parts: TrialParts,
) {
  const root = await mkdtemp(join(tmpdir(), 'pf-trial-'));
  const dir = join(root, TRIAL_ID);
  const guard = makeGuard(root);
  const reworkWord = parts.reworkWord ?? '退回';
  const stop: TrialStop = (kind, ...why) => {
    row[kind].push(...why);
    return false;
  };
  try {
    const state = await parts.open?.(root, dir, guard) ?? {};
    await guard.open(TRIAL_ID, { project: TRIAL_ID, header: freezeHeader(header), lane_pin: {}, ...state.lane }, {});
    const readable = state.readable ?? (line => line);
    const passes: TrialPasses = async action => {
      try {
        await action();
        return true;
      } catch (error) {
        if (!(error instanceof PfError) || error.code !== ERROR_CODES.ErrDaemonConflict) throw error;
        const lines = error.detail.split('\n').filter(line => line.startsWith('- 缺 ')).map(line => readable(line.slice(2)));
        return stop('engine', ...lines);
      }
    };
    const ctx: WalkContext = { dir, guard, state, parts, stop };
    for (const { step: id, says } of items) {
      const step = header.steps.find(s => s.id === id)!;
      if (!await moveStep(header, guard, step, reworkWord, stop)) return;
      row.steps.push(id);
      const ok = step.run === 'session' || scriptOf(step)
        ? await workStep(ctx, step, says)
        : state.use
          ? await state.use(step, says, { row, stop, passes })
          : stop('extra', `${step.id} 的步骤类型 ${step.run} 当前试跑不支持`);
      if (!ok) return;
    }
    row.end = end;
    if (end === 'done') {
      const doneParts = {
        dir: () => dir,
        stamp: state.stamp,
        rowVersion: state.rowVersion,
        judge: state.judge,
        fieldPass: parts.fieldPass,
        where: state.where,
        stale: state.stale,
        owed: state.owed,
        words: state.words ?? runWords,
      };
      await passes(() => checkDone({ guard, hub: TRIAL_ID }, doneParts, { wi: TRIAL_ID, why: TRIAL_ID }));
    } else if (row.path === 'normal' || row.path === 'rework') {
      stop('extra', `这条路要走到完成，不能停在 ${end}`);
    }
    if (row.path === 'rework' && !guard.get(TRIAL_ID).rework) {
      stop('extra', `这条路没有${reworkWord}：要有一步往回走到会话步骤`);
    }
    const failing = parts.failing ?? defaultFailing;
    if (row.path === 'failed' && !items.some(({ step: id, says }) => failing(header.steps.find(s => s.id === id)!, says))) {
      stop('extra', parts.noFailWhy ?? '这条路没有一步失败：至少一步写 status: fail 或 red');
    }
  } finally {
    await guard.close();
    await rm(root, { recursive: true, force: true });
  }
}

async function trialRow(header: LaneHeader, path: LaneTrialPath, script: TrialScript, parts: TrialParts): Promise<LaneTrialRow> {
  const row: LaneTrialRow = { path, status: 'pass', steps: [], engine: [], extra: [], mergeChecks: 0 };
  if ('error' in script) {
    return { ...row, status: 'fail', ...(script.at !== undefined && { at: script.at }), extra: [script.error] };
  }
  if ('reason' in script) {
    const sessions = header.steps.filter(s => s.run === 'session').map(s => s.id);
    const back = path === 'rework' && header.steps.find(s => s.back?.some(id => sessions.includes(id)));
    const reworkPath = laneTrialWords(parts).paths.rework;
    const why = path === 'normal'
      ? '正常这条路不能写不适用'
      : back ? `${back.id} 能退回会话步骤，${reworkPath}这条路不能写不适用` : undefined;
    return { ...row, reason: script.reason, status: why ? 'fail' : 'na', extra: why ? [why] : [] };
  }
  await walk(header, script, row, parts);
  if (row.engine.length || row.extra.length) {
    row.status = 'fail';
    row.at = row.steps.at(-1);
  }
  return row;
}

export async function runTrial(
  { header, trial }: { header: LaneHeader; trial?: string | TrialData },
  parts: TrialParts = {},
): Promise<LaneTrial> {
  const words = parts.words ? { words: parts.words } : {};
  if (trial === undefined) return { ok: false, missing: true, paths: [], problems: [], ...words };
  const parsed = typeof trial === 'string' ? parseTrial(trial, header, parts.flags) : trial;
  const { paths: scripts } = parsed;
  const problems = [...parsed.problems];
  const names = (Object.keys(LANE_TRIAL_PATHS) as LaneTrialPath[]).filter(name => scripts[name]);
  const paths = await Promise.all(names.map(name => trialRow(header, name, scripts[name]!, parts)));
  const read = Object.values(scripts);
  if (read.length && !read.some(script => 'error' in script)) {
    const reached = new Set(read.flatMap(script => 'items' in script ? script.items.map(item => item.step) : []));
    problems.push(...header.steps.filter(s => !reached.has(s.id)).map(s => `没有一条路走到 ${s.id}`));
  }
  return { ok: !problems.length && paths.every(({ status }) => status !== 'fail'), missing: false, paths, problems, ...words };
}
