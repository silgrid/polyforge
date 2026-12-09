// The host's 管家 routes and a running work item's run view, read and written by the 运行态 panel and 设置 › AIHub.
// Every route sits behind the host login like the other /api/polyforge routes: a step agent holds no host login, so it
// reaches none of them.
import { cellNamePattern, projectNamePattern } from '@polyforge/shared';
import { record } from '../shared/wire.ts';
import { isoTime, validStep } from '../shared/jobs-wire.ts';
import { hostJson } from './host-login.ts';
import type { DagStep } from './workflow-dag.tsx';

/** `no-model`: no candidate of the project's model chain can run, so no session starts; `stopped`: restarts gave up. */
export type ButlerState = 'running' | 'starting' | 'restarting' | 'stopped' | 'no-model';
export type ButlerOption = { id: string; label: string; recommended?: boolean };
/**
 * A question the butler holds for the owner (its local pending list): the context, its advice and the choices.
 * `answered`: answered while the butler's turn runs; the host sends it once that turn ends and the item goes.
 */
export type ButlerPending = {
  id: string; at: string; title: string; body?: string; slug?: string; step?: string; options: ButlerOption[];
  answered?: { reply: string; at: string };
};
export type ButlerRow = {
  cell: string; project: string; state: ButlerState; reason?: string;
  /** The butler's host session: not a row of the session list, opened by id. */
  sessionId?: string; harness?: 'pi' | 'claude'; model?: string;
  /** The session's generation: a handover starts the next one. */
  generation: number;
  context?: { used: number; threshold: number };
  lastHandoverAt?: string;
  pending: ButlerPending[];
  /** Present while the host holds the butler back for an AIHub older than it requires (`current` 未报告: none reported). */
  hub?: { waiting: true; current: string; required: string };
};
export type ButlerView = { rows: ButlerRow[]; handoverThreshold: number };
export type Handbook = {
  /** The project's part (AIHub memory); `updatedAt` its newest version. */
  project: { text: string; updatedAt?: string };
  /** The host's copy of the shipped general part: `modified` once edited, `factoryUpdated` a newer shipped one waits. */
  general: { text: string; modified: boolean; factoryUpdated: boolean };
};

/** One lane step as `pf workflows show` prints it, with the fixup_only mark (a step that runs only after its gate's fixup). */
export type RunLaneStep = DagStep & { fixup_only?: boolean };
export type RunLane = {
  name: string; max_rewinds: number; steps: RunLaneStep[];
  landing_lock?: { enter: string; exit: string } | null;
  /** The lane's uncounted rewind class (a moved base re-enters the landing lock), with its own cap. */
  uncounted_rewinds?: { max: number } | null;
};
export type RunRoundStep = { step: string; status: string; durationMs?: number; reason?: string };
/** Who set a step's per-work-item override, and when (`pf override`). */
export type RunOverride = { by: string; at: string };
/**
 * `GET /api/polyforge/run?wi&profile`: a running work item as its detail shows it — the lane, how often each step ran,
 * the rewinds taken, the rounds, tokens and the log tail.
 */
export type RunView = {
  wi: string; slug: string; profile: string; status: string; lane: RunLane; currentStep?: string;
  goal?: string; project?: string; startedAt?: string; executor?: string; local?: boolean;
  branch?: { name: string; commits?: number };
  tokens?: { input?: number; cacheRead?: number; output?: number };
  runs: Record<string, number>;
  skipped: string[];
  rewinds: { from: string; to: string; count: number }[];
  counts: { rewinds: number; uncounted: number; fixups: number };
  rounds: { round: number; steps: RunRoundStep[] }[];
  overrides: Record<string, RunOverride>;
  logTail: string[];
};

const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const list = (value: unknown) => Array.isArray(value) ? value : [];
const states: readonly ButlerState[] = ['running', 'starting', 'restarting', 'stopped', 'no-model'];

/** The host writes `hub` only while it waits; anything else is not shown. A version the AIHub did not report is null. */
function hub(value: unknown): ButlerRow['hub'] {
  if (typeof value !== 'object' || value === null) return;
  const gate = record(value);
  const required = text(gate.required);
  const current = gate.current === null ? unreported : text(gate.current);
  return gate.waiting === true && required && current ? { waiting: true, current, required } : undefined;
}

function pending(value: unknown): ButlerPending | undefined {
  const row = record(value);
  const id = text(row.id);
  const title = text(row.title);
  if (!id || !title || !isoTime(row.at)) return;
  const options = list(row.options).flatMap(item => {
    const option = record(item);
    const key = text(option.id);
    const label = text(option.label);
    return key && label ? [{ id: key, label, ...(option.recommended === true ? { recommended: true } : {}) }] : [];
  });
  const held = record(row.answered);
  const reply = text(held.reply);
  return { id, at: row.at, title, options, ...(text(row.body) ? { body: text(row.body) } : {}),
    ...(text(row.slug) ? { slug: text(row.slug) } : {}), ...(validStep(row.step) ? { step: row.step } : {}),
    ...(reply && isoTime(held.at) ? { answered: { reply, at: held.at } } : {}) };
}

export function butlerRow(value: unknown): ButlerRow | undefined {
  const row = record(value);
  const cell = text(row.cell);
  const project = text(row.project);
  const state = states.find(item => item === row.state);
  if (!cell || !project || !cellNamePattern.test(cell) || !projectNamePattern.test(project) || !state) return;
  const context = record(row.context);
  const used = count(context.used);
  const threshold = count(context.threshold);
  const harness = row.harness === 'pi' || row.harness === 'claude' ? row.harness : undefined;
  const gate = hub(row.hub);
  return {
    cell, project, state, generation: count(row.generation) ?? 0, pending: list(row.pending).flatMap(item => pending(item) ?? []),
    ...(text(row.reason) ? { reason: text(row.reason) } : {}),
    ...(text(row.sessionId) ? { sessionId: text(row.sessionId) } : {}),
    ...(harness ? { harness } : {}), ...(text(row.model) ? { model: text(row.model) } : {}),
    ...(used !== undefined && threshold ? { context: { used, threshold } } : {}),
    ...(isoTime(row.lastHandoverAt) ? { lastHandoverAt: row.lastHandoverAt } : {}),
    ...(gate ? { hub: gate } : {}),
  };
}

export const butlerStateLabels: Readonly<Record<ButlerState, string>> = {
  running: '管家运行中', starting: '管家启动中', restarting: '管家重启中', stopped: '管家已停止', 'no-model': '没有可用模型',
};
const unreported = '未报告';

/**
 * The status line both panes show for a row, in the pane's own words for the states. A running butler held back for its
 * AIHub says only that: the session runs, but no work is pulled until the AIHub is upgraded.
 */
export function butlerStateLine(row: ButlerRow, labels: Readonly<Record<ButlerState, string>> = butlerStateLabels): string {
  const state = `${labels[row.state]}${row.reason && (row.state === 'stopped' || row.state === 'no-model') ? `：${row.reason}` : ''}`;
  if (!row.hub) return state;
  const wait = `等待 AIHub 升级（当前 ${row.hub.current}，需要 ${row.hub.required}）`;
  return row.state === 'running' ? wait : `${state} · ${wait}`;
}

export function butlerView(data: Record<string, unknown>): ButlerView {
  return { rows: list(data.rows).flatMap(row => butlerRow(row) ?? []), handoverThreshold: count(data.handoverThreshold) ?? 0 };
}

function laneStep(value: unknown): RunLaneStep | undefined {
  const step = record(value);
  if (!validStep(step.id)) return;
  const flag = (key: string) => step[key] === true;
  return { id: step.id, gate: flag('gate'), on_fail: validStep(step.on_fail) ? step.on_fail : '', rewind_only: flag('rewind_only'),
    skippable: flag('skippable'), human_mergeable: flag('human_mergeable'), ...(flag('fixup_only') ? { fixup_only: true } : {}) };
}

export function runView(data: Record<string, unknown>, wi: string): RunView | null {
  const run = record(data.run);
  const lane = record(run.lane);
  const steps = list(lane.steps).flatMap(step => laneStep(step) ?? []);
  if (run.wi !== wi || !text(run.slug) || !text(run.profile) || !text(lane.name) || !steps.length) return null;
  const lock = record(lane.landing_lock);
  const uncounted = record(lane.uncounted_rewinds);
  const counts = record(run.counts);
  const tokens = record(run.tokens);
  const branch = record(run.branch);
  const runs = Object.fromEntries(Object.entries(record(run.runs)).flatMap(([step, n]) => validStep(step) && count(n) ? [[step, count(n)!]] : []));
  const overrides = Object.fromEntries(Object.entries(record(run.overrides)).flatMap(([step, value]) => {
    const row = record(value);
    return validStep(step) && text(row.by) && isoTime(row.at) ? [[step, { by: text(row.by)!, at: row.at }]] : [];
  }));
  return {
    wi, slug: text(run.slug)!, profile: text(run.profile)!, status: text(run.status) ?? 'running',
    lane: { name: text(lane.name)!, max_rewinds: count(lane.max_rewinds) ?? 0, steps,
      ...(validStep(lock.enter) && validStep(lock.exit) ? { landing_lock: { enter: lock.enter, exit: lock.exit } } : {}),
      ...(count(uncounted.max) ? { uncounted_rewinds: { max: count(uncounted.max)! } } : {}) },
    ...(validStep(run.currentStep) ? { currentStep: run.currentStep } : {}),
    ...(text(run.goal) ? { goal: text(run.goal) } : {}), ...(text(run.project) ? { project: text(run.project) } : {}),
    ...(isoTime(run.startedAt) ? { startedAt: run.startedAt } : {}), ...(text(run.executor) ? { executor: text(run.executor) } : {}),
    ...(typeof run.local === 'boolean' ? { local: run.local } : {}),
    ...(text(branch.name) ? { branch: { name: text(branch.name)!, ...(count(branch.commits) !== undefined ? { commits: count(branch.commits) } : {}) } } : {}),
    ...(Object.keys(tokens).length ? { tokens: { input: count(tokens.input), cacheRead: count(tokens.cacheRead), output: count(tokens.output) } } : {}),
    runs, skipped: list(run.skipped).filter(validStep),
    rewinds: list(run.rewinds).flatMap(item => {
      const edge = record(item);
      return validStep(edge.from) && validStep(edge.to) && count(edge.count) ? [{ from: edge.from, to: edge.to, count: count(edge.count)! }] : [];
    }),
    counts: { rewinds: count(counts.rewinds) ?? 0, uncounted: count(counts.uncounted) ?? 0, fixups: count(counts.fixups) ?? 0 },
    rounds: list(run.rounds).flatMap(item => {
      const round = record(item);
      const n = count(round.round);
      if (!n) return [];
      return [{ round: n, steps: list(round.steps).flatMap(value => {
        const step = record(value);
        return validStep(step.step) && text(step.status) ? [{ step: step.step, status: text(step.status)!,
          ...(count(step.durationMs) !== undefined ? { durationMs: count(step.durationMs) } : {}),
          ...(text(step.reason) ? { reason: text(step.reason) } : {}) }] : [];
      }) }];
    }),
    overrides, logTail: list(run.logTail).filter((line): line is string => typeof line === 'string').slice(-40),
  };
}

const path = (cell: string, project: string, action: string) =>
  `/api/butler/${encodeURIComponent(cell)}/${encodeURIComponent(project)}/${action}`;

export async function readButlers(signal?: AbortSignal): Promise<ButlerView> {
  return butlerView(await hostJson('/api/butler', { signal }));
}

/** The answer comes back as the row after the write; a write that answered without one is read again by the caller. */
async function rowWrite(route: string, body: unknown): Promise<ButlerRow | undefined> {
  return butlerRow((await hostJson(route, { method: 'POST', body })).row);
}

export const restartButler = (cell: string, project: string) => rowWrite(path(cell, project, 'restart'), {});
/**
 * An answer to one pending question: the host hands it to that project's butler session as its next prompt, or, while
 * a turn runs that takes nothing in, keeps it on the item (`answered`) until the turn ends.
 */
export const answerButler = (cell: string, project: string, id: string, answer: { option: string } | { text: string }) =>
  rowWrite(path(cell, project, 'answer'), { id, ...answer });

export async function saveHandoverThreshold(handoverThreshold: number): Promise<number> {
  return count((await hostJson('/api/butler/settings', { method: 'PUT', body: { handoverThreshold } })).handoverThreshold) ?? handoverThreshold;
}

function handbook(data: Record<string, unknown>): Handbook {
  const project = record(data.project);
  const general = record(data.general);
  return {
    project: { text: typeof project.text === 'string' ? project.text : '', ...(isoTime(project.updatedAt) ? { updatedAt: project.updatedAt } : {}) },
    general: { text: typeof general.text === 'string' ? general.text : '', modified: general.modified === true, factoryUpdated: general.factoryUpdated === true },
  };
}

export async function readHandbook(cell: string, project: string, signal?: AbortSignal): Promise<Handbook> {
  return handbook(await hostJson(`/api/butler/handbook?${new URLSearchParams({ cell, project })}`, { signal }));
}
export async function saveHandbook(cell: string, project: string, part: 'project' | 'general', body: string): Promise<Handbook> {
  return handbook(await hostJson('/api/butler/handbook', { method: 'PUT', body: { cell, project, part, text: body } }));
}
/** The general part back to the shipped copy. */
export async function restoreHandbook(cell: string, project: string): Promise<Handbook> {
  return handbook(await hostJson('/api/butler/handbook/restore', { method: 'POST', body: { cell, project } }));
}

export async function readRun(wi: string, profile: string, signal?: AbortSignal): Promise<RunView> {
  const view = runView(await hostJson(`/api/polyforge/run?${new URLSearchParams({ wi, profile })}`, { signal }), wi);
  if (!view) throw new Error('主机返回了无效的运行详情。');
  return view;
}

/** The 运行态 button's count: every question waiting for the owner, and each butler that is not running. */
/** The questions still waiting for the owner: one answered mid-turn waits for the butler, not for them. */
export const openQuestions = (row: ButlerRow) => row.pending.filter(item => !item.answered);
export const butlerAttention = (rows: readonly ButlerRow[]) =>
  rows.reduce((sum, row) => sum + openQuestions(row).length + (row.state === 'stopped' || row.state === 'no-model' ? 1 : 0), 0);
export const rowAttention = (row: ButlerRow) => butlerAttention([row]);
