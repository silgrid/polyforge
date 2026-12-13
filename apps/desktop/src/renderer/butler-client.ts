// The host's 管家 routes and a running work item's run view, read and written by the 运行态 panel and 设置 › AIHub.
// Every route sits behind the host login like the other /api/polyforge routes: a step agent holds no host login, so it
// reaches none of them.
import { hubNamePattern, projectNamePattern } from '../../../../packages/contract/src/index.ts';
import { record } from '../../../../packages/contract/src/index.ts';
import { isoTime, validStep } from '../../../../packages/contract/src/index.ts';
import { hostJson } from '@polyforge/ui/kit/browser';
import { client, ownerInbox } from '@polyforge/contract';
import { sceneRequest } from '@polyforge/ui/kit/browser';

/** `no-model`: no candidate of the project's model chain can run, so no session starts; `stopped`: restarts gave up. */
export type ButlerState = 'running' | 'starting' | 'restarting' | 'stopped' | 'no-model';
export type ButlerOption = { id: string; label: string; recommended?: boolean };
export type ButlerPending = {
  id: string; at: string; title: string; body?: string; slug?: string; step?: string; options: ButlerOption[];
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
};
export type ButlerView = { rows: ButlerRow[]; handoverThreshold: number };
export type Handbook = {
  /** The project's part (AIHub memory); `updatedAt` its newest version. */
  project: { text: string; updatedAt?: string };
  /** The host's copy of the shipped general part: `modified` once edited, `factoryUpdated` a newer shipped one waits. */
  general: { text: string; modified: boolean; factoryUpdated: boolean };
};

export type RunOverride = { by: string; at: string };
const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const list = (value: unknown) => Array.isArray(value) ? value : [];
const states: readonly ButlerState[] = ['running', 'starting', 'restarting', 'stopped', 'no-model'];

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
  return { id, at: row.at, title, options, ...(text(row.body) ? { body: text(row.body) } : {}),
    ...(text(row.slug) ? { slug: text(row.slug) } : {}), ...(validStep(row.step) ? { step: row.step } : {}),
  };
}

export function butlerRow(value: unknown): ButlerRow | undefined {
  const row = record(value);
  const cell = text(row.cell);
  const project = text(row.project);
  const state = states.find(item => item === row.state);
  if (!cell || !project || !hubNamePattern.test(cell) || !projectNamePattern.test(project) || !state) return;
  const context = record(row.context);
  const used = count(context.used);
  const threshold = count(context.threshold);
  const harness = row.harness === 'pi' || row.harness === 'claude' ? row.harness : undefined;
  return {
    cell, project, state, generation: count(row.generation) ?? 0, pending: list(row.pending).flatMap(item => pending(item) ?? []),
    ...(text(row.reason) ? { reason: text(row.reason) } : {}),
    ...(text(row.sessionId) ? { sessionId: text(row.sessionId) } : {}),
    ...(harness ? { harness } : {}), ...(text(row.model) ? { model: text(row.model) } : {}),
    ...(used !== undefined && threshold ? { context: { used, threshold } } : {}),
    ...(isoTime(row.lastHandoverAt) ? { lastHandoverAt: row.lastHandoverAt } : {}),
  };
}

export function butlerView(data: Record<string, unknown>): ButlerView {
  return { rows: list(data.rows).flatMap(row => butlerRow(row) ?? []), handoverThreshold: count(data.handoverThreshold) ?? 0 };
}

const path = (cell: string, project: string, action: string) =>
  `/api/butler/${encodeURIComponent(cell)}/${encodeURIComponent(project)}/${action}`;

export async function readButlers(signal?: AbortSignal): Promise<ButlerView> {
  const [view, inbox] = await Promise.all([
    hostJson('/api/butler', { signal }), client(sceneRequest)(ownerInbox.list, { query: 'for=owner&unread=true', signal }),
  ]);
  const result = butlerView(view);
  for (const row of result.rows) row.pending = list(inbox).flatMap(value => {
    const item = record(value);
    if (item.read || item.hub !== row.cell || item.project !== row.project) return [];
    const ref = record(item.ref);
    return pending({ ...item, title: item.text, slug: ref.wi, step: ref.step }) ?? [];
  });
  return result;
}

/** The answer comes back as the row after the write; a write that answered without one is read again by the caller. */
async function rowWrite(route: string, body: unknown): Promise<ButlerRow | undefined> {
  return butlerRow((await hostJson(route, { method: 'POST', body })).row);
}

export const restartButler = (cell: string, project: string) => rowWrite(path(cell, project, 'restart'), {});
export const answerButler = (id: string, reply?: string) => client(sceneRequest)(ownerInbox.ack, { body: { id, reply } });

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

export type RunSummary = { executor?: string; local?: boolean; overrides: Record<string, RunOverride> };

export async function readRunSummary(wi: string, profile: string, signal: AbortSignal): Promise<RunSummary | undefined> {
  const { run } = await hostJson(`/api/polyforge/run?${new URLSearchParams({ wi, profile })}`, { signal });
  const summary = record(run);
  if (summary.wi !== wi) return;
  const overrides = Object.fromEntries(Object.entries(record(summary.overrides)).flatMap(([step, value]) => {
    const row = record(value);
    return validStep(step) && typeof row.by === 'string' && isoTime(row.at) ? [[step, { by: row.by, at: row.at }]] : [];
  }));
  return { executor: text(summary.executor), local: typeof summary.local === 'boolean' ? summary.local : undefined, overrides };
}

export const openQuestions = (row: ButlerRow) => row.pending;
export const butlerAttention = (rows: readonly ButlerRow[]) =>
  rows.reduce((sum, row) => sum + openQuestions(row).length + (row.state === 'stopped' || row.state === 'no-model' ? 1 : 0), 0);
export const rowAttention = (row: ButlerRow) => butlerAttention([row]);
