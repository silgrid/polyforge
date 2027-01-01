import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  LANE_TRIAL_PATHS, scriptOf,
  type LaneHeader, type LaneStep, type LaneTrial, type LaneTrialPath, type LaneTrialRow,
} from '@polyforge/contract';
import { ERROR_CODES } from '@polyforge/contract/host';
import { PfError } from '@polyforge/kernel';
import { oweKey } from '../model/header.ts';
import type { Run, ScriptEnd } from '../model/run.ts';
import { parseTrial, type TrialFlags, type TrialItem, type TrialSays, type TrialScript } from '../model/trial.ts';
import { check } from './check.ts';
import { checkDone } from './done.ts';
import { Guard } from './guard.ts';
import { append, checkHandoff, handoff, type HandoffInput, type Heads } from './records.ts';
import { freezeHeader } from './snapshot.ts';
import { Slots } from './slots.ts';
import { runDir } from './store.ts';
import { runWords } from './words.ts';

export const TRIAL_ID = 'trial';
const session = 'trial';

export type TrialEvidence = { argv: string[]; cwd: string; extra?: Record<string, unknown> };
export type TrialStop = (kind: 'engine' | 'extra', ...why: string[]) => false;
export type TrialPasses = (action: () => Promise<unknown>) => Promise<boolean>;

export type TrialSession = {
  guard: Guard;
  beforeWork?(step: LaneStep, says: TrialSays): Promise<void>;
  heads(run: Run): Promise<Heads>;
  evidence(run: Run, step: LaneStep, label: string): Promise<TrialEvidence[]>;
  checkStep(run: Run, stepId: string): Promise<{ owe: string; status: 'missing' | 'ok' | 'stale' }[]>;
  use?(step: LaneStep, says: TrialSays, tools: { row: LaneTrialRow; stop: TrialStop; passes: TrialPasses }): Promise<boolean>;
  checkDone(): Promise<unknown>;
  readable?(line: string): string;
};

export type TrialParts = {
  flags?: TrialFlags;
  failing?(says: TrialSays): boolean;
  noFailWhy?: string;
  defaultField?(name: string): string;
  checkHandoff?(step: LaneStep, input: HandoffInput, fields: Record<string, string>): Record<string, string>;
  open?(root: string, dir: string, header: LaneHeader): Promise<TrialSession>;
};

type WalkContext = {
  dir: string;
  state: TrialSession;
  parts: TrialParts;
  stop: TrialStop;
};

const defaultFailing = ({ status, red }: TrialSays) => status === 'fail' || !!red?.length;

function putFile(root: string, path: string, text: string) {
  const file = join(root, path);
  mkdirSync(path.endsWith('/') ? file : dirname(file), { recursive: true });
  if (!path.endsWith('/')) writeFileSync(file, text);
}

async function openPlain(root: string, dir: string, header: LaneHeader): Promise<TrialSession> {
  const guard = new Guard({
    root, hub: TRIAL_ID, bus: { publish() {} }, slots: new Slots({ job: 1, task: 1, heavy: 1 }),
    stepTimeoutMs: 3_600_000, stop: async () => {}, pendingwrites: { enqueue: async () => {} }, sessionMessages: () => [],
  }, {
    dir: runId => runDir(root, runId),
    copy: () => undefined,
    unreachable: () => false,
    landing: () => ({ queues: () => false, async leave() {}, async recover() {} }),
    apart: () => undefined,
  });
  const emptyHeads = async () => ({});
  const noPlan = async () => undefined;
  await guard.open(TRIAL_ID, { project: TRIAL_ID, header: freezeHeader(header), lane_pin: {} }, {});
  return {
    guard,
    heads: emptyHeads,
    evidence: async () => [{ argv: ['true'], cwd: dir }],
    checkStep: (run, stepId) => check({ heads: emptyHeads, plan: noPlan }, run, guard.ledger(TRIAL_ID), dir, stepId),
    checkDone: () => checkDone(
      { guard, hub: TRIAL_ID },
      { dir: () => dir, heads: emptyHeads, plan: noPlan, words: runWords },
      { wi: TRIAL_ID, why: TRIAL_ID },
    ),
  };
}

async function moveStep(header: LaneHeader, guard: Guard, step: LaneStep, stop: TrialStop): Promise<boolean> {
  const run = guard.get(TRIAL_ID);
  const at = (id: string) => header.steps.findIndex(s => s.id === id);
  const from = header.steps[at(run.step)];
  const backward = !!from && at(step.id) < at(from.id);
  if (backward && !from.back?.includes(step.id)) {
    return stop('extra', `流程图上没有这条返工箭头：${from.id} 的 back 里没有 ${step.id}`);
  }
  const action = backward && step.run === 'session' ? 'rework' : 'next';
  const next = await guard.apply(TRIAL_ID, { kind: 'decision', action, target: step.id, why: TRIAL_ID }, run);
  return next.status === 'active' || stop('engine', `返工超过 ${header.max_rework ?? 2} 次，引擎停下`);
}

async function workStep(ctx: WalkContext, step: LaneStep, says: TrialSays): Promise<boolean> {
  const { dir, state, parts, stop } = ctx;
  const { guard } = state;
  const script = scriptOf(step);
  const started = script
    ? { kind: 'tool.started' as const, tool: 'script' as const, step: step.id }
    : { kind: 'step.started' as const, step: step.id, session };
  const run = await guard.apply(TRIAL_ID, started);
  await state.beforeWork?.(step, says);
  const now = await state.heads(run);
  const owed = (step.owes ?? []).map(oweKey).filter(key => !says.missing?.includes(key));
  const names = (kind: string) => owed.filter(key => key.startsWith(`${kind}:`)).map(key => key.slice(kind.length + 1));
  for (const file of names('file')) putFile(dir, file, file.endsWith('.json') ? '{}' : 'trial\n');
  const red = script && says.status ? [step.id] : says.red ?? [];
  for (const label of new Set([...script ? [step.id] : names('evidence'), ...red])) {
    for (const { argv, cwd, extra } of await state.evidence(run, step, label)) {
      append(join(dir, 'evidence.jsonl'), {
        id: `${step.id}@${run.round}`,
        step: step.id,
        round: run.round,
        ...(!script && { session }),
        heads: now,
        label,
        ...extra,
        argv,
        cwd,
        exit: red.includes(label) ? 1 : 0,
      });
    }
  }
  const defaultField = parts.defaultField ?? (() => 'trial');
  const fields = { ...Object.fromEntries(names('handoff').map(name => [name, defaultField(name)])), ...says.handoff };
  const input: HandoffInput = { status: says.status ?? 'done', body: 'trial' };
  let read: Record<string, string>;
  try {
    read = parts.checkHandoff ? parts.checkHandoff(step, input, fields) : checkHandoff(input, fields);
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
  const short = (await state.checkStep(guard.get(TRIAL_ID), step.id)).filter(({ status }) => status !== 'ok').map(({ owe }) => owe);
  return !short.length || stop('extra', `${step.id} 少交了 ${short.join('、')}，启动智能体按手册会退回去补`);
}

async function walk(
  header: LaneHeader,
  { items, end }: { items: TrialItem[]; end: 'done' | 'ask' | 'fail' },
  row: LaneTrialRow,
  parts: TrialParts,
) {
  const root = await mkdtemp(join(tmpdir(), 'pf-trial-'));
  const dir = join(root, TRIAL_ID);
  const stop: TrialStop = (kind, ...why) => {
    row[kind].push(...why);
    return false;
  };
  let state: TrialSession | undefined;
  try {
    state = await (parts.open ?? openPlain)(root, dir, header);
    const active = state;
    const readable = active.readable ?? (line => line);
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
    const ctx: WalkContext = { dir, state: active, parts, stop };
    for (const { step: id, says } of items) {
      const step = header.steps.find(s => s.id === id)!;
      if (!await moveStep(header, active.guard, step, stop)) return;
      row.steps.push(id);
      const ok = step.run === 'session' || scriptOf(step)
        ? await workStep(ctx, step, says)
        : active.use
          ? await active.use(step, says, { row, stop, passes })
          : stop('extra', `${step.id} 的步骤类型 ${step.run} 当前试跑不支持`);
      if (!ok) return;
    }
    row.end = end;
    if (end === 'done') await passes(() => active.checkDone());
    else if (row.path === 'normal' || row.path === 'rework') stop('extra', `这条路要走到完成，不能停在 ${end}`);
    if (row.path === 'rework' && !active.guard.get(TRIAL_ID).rework) {
      stop('extra', '这条路没有返工：要有一步往回走到会话步骤');
    }
    const failing = parts.failing ?? defaultFailing;
    if (row.path === 'failed' && !items.some(({ says }) => failing(says))) {
      stop('extra', parts.noFailWhy ?? '这条路没有一步失败：至少一步写 status: fail 或 red');
    }
  } finally {
    await state?.guard.close();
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
    const why = path === 'normal'
      ? '正常这条路不能写不适用'
      : back ? `${back.id} 能退回会话步骤，返工这条路不能写不适用` : undefined;
    return { ...row, reason: script.reason, status: why ? 'fail' : 'na', extra: why ? [why] : [] };
  }
  await walk(header, script, row, parts);
  if (row.engine.length || row.extra.length) {
    row.status = 'fail';
    row.at = row.steps.at(-1);
  }
  return row;
}

export async function runTrial({ header, trial }: { header: LaneHeader; trial?: string }, parts: TrialParts = {}): Promise<LaneTrial> {
  if (trial === undefined) return { ok: false, missing: true, paths: [], problems: [] };
  const { paths: scripts, problems } = parseTrial(trial, header, parts.flags);
  const names = (Object.keys(LANE_TRIAL_PATHS) as LaneTrialPath[]).filter(name => scripts[name]);
  const paths = await Promise.all(names.map(name => trialRow(header, name, scripts[name]!, parts)));
  const read = Object.values(scripts);
  if (read.length && !read.some(script => 'error' in script)) {
    const reached = new Set(read.flatMap(script => 'items' in script ? script.items.map(item => item.step) : []));
    problems.push(...header.steps.filter(s => !reached.has(s.id)).map(s => `没有一条路走到 ${s.id}`));
  }
  return { ok: !problems.length && paths.every(({ status }) => status !== 'fail'), missing: false, paths, problems };
}
