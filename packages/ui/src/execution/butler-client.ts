// The host's 管家 routes and a running work item's run view, read and written by the 运行态 panel and 设置 › AIHub.
// Every route sits behind the host login like the other /api/polyforge routes: a step agent holds no host login, so it
// reaches none of them.
import { record, type Harness } from '@polyforge/contract';
import { isoTime, validStep } from '@polyforge/contract';
import { hostJson } from '@polyforge/ui/kit/browser';
import { client, ownerInbox } from '@polyforge/contract';
import { sceneRequest } from '@polyforge/ui/kit/browser';

/** `no-model`: no candidate of the project's model chain can run, so no session starts; `stopped`: restarts gave up. */
export type ButlerState = 'running' | 'starting' | 'restarting' | 'stopped' | 'no-model';
export const butlerStateLabels: Record<ButlerState, string> = {
  running: '管家运行中', starting: '管家启动中', restarting: '管家重启中', stopped: '管家已停止', 'no-model': '没有可用模型',
};
export type ButlerOption = { id: string; label: string; recommended?: boolean };
export type ButlerPending = {
  id: string; at: string; title: string; body?: string; slug?: string; step?: string; options: ButlerOption[];
  /** The question's Cell and project (the inbox message's hub and project), not the sender's. */
  cell: string; project: string;
};
export type ButlerRow = {
  cell: string; project: string; state: ButlerState; reason?: string;
  /** The workspace directory whose project settings hold its model chain. */
  cwd: string;
  /** The butler's host session: not a row of the session list, opened by id. */
  sessionId?: string; harness?: Harness; model?: string;
  /** The session's generation: a handover starts the next one. */
  generation: number;
  context?: { used: number; threshold: number };
  lastHandoverAt?: string;
  pending: ButlerPending[];
  /** A ticket butler row's work item. */
  wi?: string;
  /** The latest archived ticket butler session per work item. */
  ended?: ButlerEnded[];
  /** The running ticket butler of the work item a `?wi=` read names. */
  ticket?: ButlerTicket;
};
export type ButlerTicket = Omit<ButlerRow, 'pending' | 'ended' | 'ticket'> & { wi: string };
export type ButlerEnded = { wi: string; sessionId: string; harness: Harness; cwd: string };
export type ButlerView = { rows: ButlerRow[]; handoverThreshold: number };
export type ButlerTicketRead = { running?: ButlerTicket; ended?: ButlerEnded };
export type HandbookFactoryPart = 'common' | 'project' | 'ticket';
export type HandbookPart = 'memory' | 'ticketMemory' | HandbookFactoryPart;
type FactoryHandbook = { text: string; modified: boolean; factoryUpdated: boolean };
export type Handbook = {
  /** The project butler's own book (AIHub memory); `updatedAt` its newest version. */
  memory: { text: string; updatedAt?: string };
  /** The ticket butler's own book (AIHub memory); `updatedAt` its newest version. */
  ticketMemory: { text: string; updatedAt?: string };
  /** The host's copy of each shipped factory part: `modified` once edited, `factoryUpdated` a newer shipped one waits. */
  common: FactoryHandbook;
  project: FactoryHandbook;
  ticket: FactoryHandbook;
};

const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const list = (value: unknown) => Array.isArray(value) ? value : [];

/** A butler's context size in tokens, as the panels write it: 123k, a size below a thousand unchanged. */
export const kilo = (value: number) => value >= 1000 ? `${Math.round(value / 1000)}k` : String(value);

/** An owner-inbox question as the butler panels ask it: `title` the message's text, `slug` the work item it names. */
function pending(value: unknown, cell: string, project: string): ButlerPending | undefined {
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
  return { id, at: row.at, title, options, cell, project, ...(text(row.body) ? { body: text(row.body) } : {}),
    ...(text(row.slug) ? { slug: text(row.slug) } : {}), ...(validStep(row.step) ? { step: row.step } : {}),
  };
}

const path = (cell: string, project: string, action: string) =>
  `/api/butler/${encodeURIComponent(cell)}/${encodeURIComponent(project)}/${action}`;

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

/** The pending questions of a project's butler that name a work item by its wi_ ID or slug. */
export function runAsks(rows: readonly ButlerRow[] | undefined, cell: string, project: string, refs: readonly (string | undefined)[]): readonly ButlerPending[] {
  const keys = new Set(refs.filter((value): value is string => Boolean(value)));
  return rows?.find(row => row.cell === cell && row.project === project)?.pending.filter(item => item.slug !== undefined && keys.has(item.slug)) ?? [];
}

/** The answer comes back as the row after the write; a write that answered without one is read again by the caller. */
async function rowWrite(route: string, body: unknown): Promise<ButlerRow | undefined> {
  return (await hostJson(route, { method: 'POST', body })).row as ButlerRow | undefined;
}

export const restartButler = (cell: string, project: string, wi?: string) => rowWrite(path(cell, project, 'restart'), wi ? { wi } : {});
export async function readTicketButler(cell: string, project: string, wi: string, signal?: AbortSignal): Promise<ButlerTicketRead> {
  const view = await hostJson(`/api/butler?${new URLSearchParams({ wi })}`, { signal }) as ButlerView;
  const row = view.rows.find(item => item.cell === cell && item.project === project);
  return { ...(row?.ticket && { running: row.ticket }), ...(row?.ended?.find(item => item.wi === wi) && { ended: row.ended.find(item => item.wi === wi) }) };
}
/** How many active tickets of the mapped projects wait for the project butler's acceptance. */
export async function readAwaitingAcceptance(rows: readonly ButlerRow[], signal?: AbortSignal): Promise<number> {
  const counts = await Promise.all(rows.filter(row => !row.wi).map(async row => {
    const data = await hostJson(`/api/polyforge/runs?${new URLSearchParams({ hub: row.cell, project: row.project })}`, { signal }) as {
      runs?: { status?: string; awaiting?: string }[];
    };
    return Array.isArray(data.runs) ? data.runs.filter(run => run.status === 'active' && run.awaiting === 'acceptance').length : 0;
  }));
  return counts.reduce((sum, count) => sum + count, 0);
}
export const answerButler = (id: string, reply?: string) => client(sceneRequest)(ownerInbox.ack, { body: { id, reply } });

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

/** The 运行态 button's count: one for each pending question, and one for each butler that is not running. */
export const butlerAttention = (rows: readonly ButlerRow[]) =>
  rows.reduce((sum, row) => sum + row.pending.length + (row.state === 'stopped' || row.state === 'no-model' ? 1 : 0), 0);
