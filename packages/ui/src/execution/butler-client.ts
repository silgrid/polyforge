import { record, type Harness } from '@polyforge/contract';
import { isoTime, validStep } from '@polyforge/contract';
import type { SettingsProblems } from '@polyforge/contract';
import { hostJson } from '@polyforge/ui/kit/browser';
import { client, ownerInbox } from '@polyforge/contract';
import { sceneRequest } from '@polyforge/ui/kit/browser';

export type ButlerState = 'running' | 'starting' | 'restarting' | 'stopped' | 'no-model';
export const butlerStateLabels: Record<ButlerState, string> = {
  running: '管家运行中', starting: '管家启动中', restarting: '管家重启中', stopped: '管家已停止', 'no-model': '没有可用模型',
};
export type ButlerOption = { id: string; label: string; recommended?: boolean };
export type ButlerPending = {
  id: string; at: string; title: string; body?: string; step?: string; options: ButlerOption[];
  cell: string; project: string; slug: string;
};
export type ButlerRow = {
  cell: string; project: string;
  pending: ButlerPending[];
  unread?: { reason: string; file?: string } & Partial<SettingsProblems>;
  ended?: ButlerEnded[];
  ticket?: ButlerTicket;
};
export type ButlerTicket = {
  wi: string; state: ButlerState; reason?: string;
  sessionId?: string; generation: number; public?: boolean;
};
export type ButlerEnded = { wi: string; sessionId: string; harness: Harness; cwd: string };
export type ButlerView = { rows: ButlerRow[]; handoverThreshold: number } & HandoverLines;
/** 0 leaves a line out. */
export type HandoverLines = { auto: boolean; messages: number; megabytes: number };
export type ButlerTicketRead = { running?: ButlerTicket; ended?: ButlerEnded };
export type HandbookFactoryPart = 'common' | 'ticket';
export type HandbookPart = 'ticketMemory' | HandbookFactoryPart;
type FactoryHandbook = { text: string; modified: boolean; factoryUpdated: boolean };
export type Handbook = {
  ticketMemory: { text: string; updatedAt?: string };
  common: FactoryHandbook;
  ticket: FactoryHandbook;
};

const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const list = (value: unknown) => Array.isArray(value) ? value : [];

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

export function runAsks(rows: readonly ButlerRow[] | undefined, cell: string, project: string, refs: readonly (string | undefined)[]): readonly ButlerPending[] {
  const keys = new Set(refs.filter((value): value is string => Boolean(value)));
  return rows?.find(row => row.cell === cell && row.project === project)?.pending.filter(item => keys.has(item.slug)) ?? [];
}

export const restartButler = (cell: string, project: string, wi: string) => hostJson(
  `/api/butler/${encodeURIComponent(cell)}/${encodeURIComponent(project)}/restart`, { method: 'POST', body: { wi } });
export const publishButler = (sessionId: string, shared: boolean) => hostJson(
  `/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'PATCH', body: { public: shared } });
export async function readTicketButler(cell: string, project: string, wi: string, signal?: AbortSignal): Promise<ButlerTicketRead> {
  const view = await hostJson(`/api/butler?${new URLSearchParams({ wi })}`, { signal }) as ButlerView;
  const row = view.rows.find(item => item.cell === cell && item.project === project);
  return { ...(row?.ticket && { running: row.ticket }), ...(row?.ended?.find(item => item.wi === wi) && { ended: row.ended.find(item => item.wi === wi) }) };
}
export const answerTicket = (id: string, reply?: string) => hostJson('/api/inbox/ack', { method: 'POST', body: { id, reply } });

export const saveHandover = async (body: Partial<HandoverLines & { handoverThreshold: number }>) =>
  await hostJson('/api/butler/settings', { method: 'PUT', body }) as HandoverLines & { handoverThreshold: number };

export async function readHandbook(cell: string, project: string, signal?: AbortSignal): Promise<Handbook> {
  return await hostJson(`/api/butler/handbook?${new URLSearchParams({ cell, project })}`, { signal }) as Handbook;
}
export async function saveHandbook(cell: string, project: string, part: HandbookPart, body: string): Promise<Handbook> {
  return await hostJson('/api/butler/handbook', { method: 'PUT', body: { cell, project, part, text: body } }) as Handbook;
}
export async function restoreHandbook(cell: string, project: string, part: HandbookFactoryPart): Promise<Handbook> {
  return await hostJson('/api/butler/handbook/restore', { method: 'POST', body: { cell, project, part } }) as Handbook;
}
