import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RunsScope } from '@polyforge/contract';
import { errorText } from '@polyforge/kernel';
import type { Connected } from '../station/ticket-mail.ts';

export const TicketSessionsFile = 'ticket-sessions.jsonl';

export type TicketSessionHow = 'claim' | 'submit' | 'start';

export type TicketSessionRow = {
  at: number;
  hub: string;
  wi: string;
  session: string;
  how: TicketSessionHow;
  by?: string;
};

export type TicketRef = {
  hub: string;
  wi: string;
};

export interface ResolveStartInput {
  state: string;
  starter: string;
  hub?: string;
  aboutWi?: string;
  step?: TicketRef;
  hubs: ReadonlyMap<string, Connected>;
  heir(id: string): string;
}

export function recordTicketSession(state: string, row: TicketSessionRow, log: (line: string) => void): void {
  try {
    appendFileSync(join(state, TicketSessionsFile), `${JSON.stringify(row)}\n`, { mode: 0o600 });
  } catch (error) {
    log(`ticket-sessions: ${errorText(error)}\n`);
  }
}

export function readTicketSessions(state: string): TicketSessionRow[] {
  let raw: string;
  try {
    raw = readFileSync(join(state, TicketSessionsFile), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const rows: TicketSessionRow[] = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    try {
      rows.push(JSON.parse(line) as TicketSessionRow);
    } catch {}
  }
  return rows;
}

export function heldTicketsForSession(
  state: string,
  starter: string,
  hubs: ReadonlyMap<string, Connected>,
  heir: (id: string) => string,
): TicketRef[] {
  const claimedBy = new Map<string, string>();
  for (const row of readTicketSessions(state)) {
    if (row.how === 'claim') claimedBy.set(`${row.hub}\0${row.wi}`, row.session);
  }
  const starterHeir = heir(starter);
  const held: TicketRef[] = [];
  for (const [hub, c] of hubs) {
    for (const claim of c.manual?.list() ?? []) {
      if (claim.state !== 'held') continue;
      const owner = claimedBy.get(`${hub}\0${claim.work_item_id}`);
      if (owner !== undefined && heir(owner) === starterHeir) {
        held.push({ hub, wi: claim.work_item_id });
      }
    }
  }
  return held;
}

function findLocalTicket(ref: string, hubs: ReadonlyMap<string, Connected>): TicketRef | undefined {
  for (const [hub, c] of hubs) {
    const local = c.guard.list().find(run => run.wi === ref || run.lane.slug === ref);
    if (local) return { hub, wi: local.wi };
    const manual = c.manual?.list().find(row => row.work_item_id === ref || row.slug === ref);
    if (manual) return { hub, wi: manual.work_item_id };
  }
  return undefined;
}

export function resolveStartTicket(input: ResolveStartInput): TicketRef | undefined {
  if (input.step) return input.step.hub === RunsScope.hub ? undefined : input.step;
  const ref = input.aboutWi?.trim() ?? '';
  if (ref) return findLocalTicket(ref, input.hubs);
  const held = heldTicketsForSession(input.state, input.starter, input.hubs, input.heir);
  return held.length === 1 ? held[0] : undefined;
}

export function recordStartTicket(
  input: ResolveStartInput & { child: string; at?: number; log: (line: string) => void },
): void {
  const at = input.at ?? Date.now();
  const write = (target: TicketRef) => recordTicketSession(input.state, {
    at,
    hub: target.hub,
    wi: target.wi,
    session: input.child,
    how: 'start',
    by: input.starter,
  }, input.log);
  try {
    const target = resolveStartTicket(input);
    if (target) {
      write(target);
      return;
    }
  } catch (error) {
    input.log(`ticket-sessions: ${errorText(error)}\n`);
    return;
  }
  const ref = input.aboutWi?.trim() ?? '';
  const conn = !input.step && ref && input.hub ? input.hubs.get(input.hub) : undefined;
  if (!conn) return;
  const hub = input.hub!;
  void conn.client.getWorkItem(ref).then(
    item => { if (item?.id) write({ hub, wi: item.id }); },
    error => { input.log(`ticket-sessions: ${errorText(error)}\n`); },
  );
}
