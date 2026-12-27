// The host's 管家 routes and a running work item's run view, read and written by the 运行态 panel and 设置 › AIHub.
// Every route sits behind the host login like the other /api/polyforge routes: a step agent holds no host login, so it
// reaches none of them.
import { record, type Harness } from '@polyforge/contract';
import { isoTime, validStep } from '@polyforge/contract';
import type { SettingsProblems } from '@polyforge/contract';
import { hostJson } from '@polyforge/ui/kit/browser';
import { client, ownerInbox } from '@polyforge/contract';
import { sceneRequest } from '@polyforge/ui/kit/browser';

/** `no-model`: no candidate of the ticket butler's model chain can run, so no session starts; `stopped`: restarts gave up. */
export type ButlerState = 'running' | 'starting' | 'restarting' | 'stopped' | 'no-model';
export const butlerStateLabels: Record<ButlerState, string> = {
  running: '管家运行中', starting: '管家启动中', restarting: '管家重启中', stopped: '管家已停止', 'no-model': '没有可用模型',
};
export type ButlerOption = { id: string; label: string; recommended?: boolean };
export type ButlerPending = {
  id: string; at: string; title: string; body?: string; step?: string; options: ButlerOption[];
  /** The question's ticket: its Cell, its project and its wi_ ID or slug. */
  cell: string; project: string; slug: string;
};
/** One mapped project: its butlers' unanswered questions, and with a `?wi=` read that ticket's butler. */
export type ButlerRow = {
  cell: string; project: string;
  pending: ButlerPending[];
  /** Its settings on this host cannot be used now, so none of its tickets starts; the problems and the file they are in, once it reads as JSON. */
  unread?: { reason: string; file?: string } & Partial<SettingsProblems>;
  /** The latest archived ticket butler session per work item. */
  ended?: ButlerEnded[];
  /** The running ticket butler of the work item a `?wi=` read names. */
  ticket?: ButlerTicket;
};
export type ButlerTicket = {
  wi: string; state: ButlerState; reason?: string;
  /** Its host session: not a row of the session list, opened by id. A handover starts the next generation. */
  sessionId?: string; generation: number;
};
export type ButlerEnded = { wi: string; sessionId: string; harness: Harness; cwd: string };
export type ButlerView = { rows: ButlerRow[]; handoverThreshold: number };
export type ButlerTicketRead = { running?: ButlerTicket; ended?: ButlerEnded };
export type HandbookFactoryPart = 'common' | 'ticket';
export type HandbookPart = 'ticketMemory' | HandbookFactoryPart;
type FactoryHandbook = { text: string; modified: boolean; factoryUpdated: boolean };
export type Handbook = {
  /** The ticket butler's own book (AIHub memory); `updatedAt` its newest version. */
  ticketMemory: { text: string; updatedAt?: string };
  /** The host's copy of each shipped factory part: `modified` once edited, `factoryUpdated` a newer shipped one waits. */
  common: FactoryHandbook;
  ticket: FactoryHandbook;
};

const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const list = (value: unknown) => Array.isArray(value) ? value : [];

/** An owner-inbox question as the run views ask it: `title` the first line of the message's text, `body` the rest, `slug` the work item it names. */
function pending(value: unknown, cell: string, project: string): ButlerPending | undefined {
  const row = record(value);
  const id = text(row.id);
  const [title, ...rest] = (text(row.title) ?? '').trim().split('\n');
  const body = [...rest, text(row.body) ?? ''].join('\n').trim();
  const slug = text(row.slug);
  if (!id || !title || !slug || !isoTime(row.at)) return;
  const options = list(row.options).flatMap(item => {
    const option = record(item);
    const key = text(option.id);
    const label = text(option.label);
    return key && label ? [{ id: key, label, ...(option.recommended === true ? { recommended: true } : {}) }] : [];
  });
  return { id, at: row.at, title, options, cell, project, slug, ...(body ? { body } : {}),
    ...(validStep(row.step) ? { step: row.step } : {}),
  };
}

export async function readButlers(signal?: AbortSignal): Promise<ButlerView> {
  const [view, inbox] = await Promise.all([
    hostJson('/api/butler', { signal }), client(sceneRequest)(ownerInbox.list, { query: 'for=owner&unread=true', signal }),
  ]);
  const result = view as ButlerView;
  for (const row of result.rows) row.pending = list(inbox).flatMap(value => {
    const item = record(value);
    if (item.read || item.hub !== row.cell || item.project !== row.project) return [];
    const ref = record(item.ref);
    return pending({ ...item, title: item.text, slug: ref.wi, step: ref.step }, row.cell, row.project) ?? [];
  });
  return result;
}

/** The pending questions of a project that name a work item by its wi_ ID or slug. */
export function runAsks(rows: readonly ButlerRow[] | undefined, cell: string, project: string, refs: readonly (string | undefined)[]): readonly ButlerPending[] {
  const keys = new Set(refs.filter((value): value is string => Boolean(value)));
  return rows?.find(row => row.cell === cell && row.project === project)?.pending.filter(item => keys.has(item.slug)) ?? [];
}

export const restartButler = (cell: string, project: string, wi: string) => hostJson(
  `/api/butler/${encodeURIComponent(cell)}/${encodeURIComponent(project)}/restart`, { method: 'POST', body: { wi } });
export async function readTicketButler(cell: string, project: string, wi: string, signal?: AbortSignal): Promise<ButlerTicketRead> {
  const view = await hostJson(`/api/butler?${new URLSearchParams({ wi })}`, { signal }) as ButlerView;
  const row = view.rows.find(item => item.cell === cell && item.project === project);
  return { ...(row?.ticket && { running: row.ticket }), ...(row?.ended?.find(item => item.wi === wi) && { ended: row.ended.find(item => item.wi === wi) }) };
}
/** The owner's formal answer: `id` the question's, or the wi_ ID of a ticket that waits without one. Without `reply` a question is only read. */
export const answerTicket = (id: string, reply?: string) => hostJson('/api/inbox/ack', { method: 'POST', body: { id, reply } });

export async function saveHandoverThreshold(handoverThreshold: number): Promise<number> {
  return count((await hostJson('/api/butler/settings', { method: 'PUT', body: { handoverThreshold } })).handoverThreshold) ?? handoverThreshold;
}

export async function readHandbook(cell: string, project: string, signal?: AbortSignal): Promise<Handbook> {
  return await hostJson(`/api/butler/handbook?${new URLSearchParams({ cell, project })}`, { signal }) as Handbook;
}
export async function saveHandbook(cell: string, project: string, part: HandbookPart, body: string): Promise<Handbook> {
  return await hostJson('/api/butler/handbook', { method: 'PUT', body: { cell, project, part, text: body } }) as Handbook;
}
/** One factory part back to the shipped copy. */
export async function restoreHandbook(cell: string, project: string, part: HandbookFactoryPart): Promise<Handbook> {
  return await hostJson('/api/butler/handbook/restore', { method: 'POST', body: { cell, project, part } }) as Handbook;
}

export type RunSummary = { executor?: string; local?: boolean };

export async function readRunSummary(wi: string, profile: string, signal: AbortSignal): Promise<RunSummary | undefined> {
  const { run } = await hostJson(`/api/polyforge/run?${new URLSearchParams({ wi, profile })}`, { signal });
  if (!run) return;
  return run as RunSummary;
}
