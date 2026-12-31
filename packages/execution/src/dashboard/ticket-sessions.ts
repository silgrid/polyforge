import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { object as record } from '@polyforge/contract';
import { errorText } from '@polyforge/kernel';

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

export interface TicketLookupHub {
  readonly manual?: {
    list(): readonly { work_item_id: string; slug: string; project: string; state: string }[];
  };
  readonly guard: {
    list(): readonly { wi: string; lane: { slug?: unknown; project: string } }[];
  };
  readonly client?: {
    getWorkItem(ref: string): Promise<{ id: string }>;
  };
  projectsAt?(cwd: string): string[];
}

export interface ResolveStartInput {
  state: string;
  starter: string;
  cwd?: string;
  project?: string;
  aboutWi?: string;
  step?: TicketRef;
  inStep?: boolean;
  hubs: ReadonlyMap<string, TicketLookupHub>;
  heir(id: string): string;
}

const validHow = new Set<TicketSessionHow>(['claim', 'submit', 'start']);

function parseRow(line: string): TicketSessionRow | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  const value = record(raw);
  if (!value) return undefined;
  const { at, hub, wi, session, how, by } = value;
  if (typeof at !== 'number' || !Number.isFinite(at)) return undefined;
  if (typeof hub !== 'string' || !hub) return undefined;
  if (typeof wi !== 'string' || !wi) return undefined;
  if (typeof session !== 'string' || !session) return undefined;
  if (typeof how !== 'string' || !validHow.has(how as TicketSessionHow)) return undefined;
  if (by !== undefined && (typeof by !== 'string' || !by)) return undefined;
  return {
    at,
    hub,
    wi,
    session,
    how: how as TicketSessionHow,
    ...(by !== undefined ? { by } : {}),
  };
}

export function recordTicketSession(
  state: string,
  row: TicketSessionRow,
  log: (line: string) => void = line => { process.stderr.write(line); },
): void {
  const entry: TicketSessionRow = {
    at: row.at,
    hub: row.hub,
    wi: row.wi,
    session: row.session,
    how: row.how,
    ...(row.by ? { by: row.by } : {}),
  };
  try {
    mkdirSync(state, { recursive: true, mode: 0o700 });
    appendFileSync(join(state, TicketSessionsFile), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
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
    if (!line.trim()) continue;
    const parsed = parseRow(line);
    if (parsed) rows.push(parsed);
  }
  return rows;
}

export function heldTicketsForSession(
  state: string,
  starter: string,
  hubs: ReadonlyMap<string, TicketLookupHub>,
  heir: (id: string) => string,
): TicketRef[] {
  const claimedBy = new Map<string, string>();
  for (const row of readTicketSessions(state)) {
    if (row.how === 'claim') claimedBy.set(`${row.hub}\0${row.wi}`, row.session);
  }
  const starterHeir = heir(starter);
  const held: TicketRef[] = [];
  for (const [hub, conn] of hubs) {
    for (const claim of conn.manual?.list() ?? []) {
      if (claim.state !== 'held') continue;
      const owner = claimedBy.get(`${hub}\0${claim.work_item_id}`);
      if (owner !== undefined && heir(owner) === starterHeir) {
        held.push({ hub, wi: claim.work_item_id });
      }
    }
  }
  return held;
}

function preferredHubOf(project?: string): string | undefined {
  if (!project) return undefined;
  const slash = project.indexOf('/');
  return slash > 0 ? project.slice(0, slash) : undefined;
}

function pickUnique(matches: readonly TicketRef[], preferredHub?: string): TicketRef | undefined {
  const seen = new Map<string, TicketRef>();
  for (const match of matches) {
    seen.set(`${match.hub}\0${match.wi}`, match);
  }
  const unique = [...seen.values()];
  if (unique.length === 1) return unique[0];
  if (unique.length > 1 && preferredHub) {
    const narrowed = unique.filter(match => match.hub === preferredHub);
    if (narrowed.length === 1) return narrowed[0];
  }
  return undefined;
}

function findLocalTicket(
  ref: string,
  hubs: ReadonlyMap<string, TicketLookupHub>,
  preferredHub?: string,
): TicketRef | undefined {
  const matches: TicketRef[] = [];
  for (const [hub, conn] of hubs) {
    for (const claim of conn.manual?.list() ?? []) {
      if (claim.work_item_id === ref || claim.slug === ref) {
        matches.push({ hub, wi: claim.work_item_id });
      }
    }
    for (const run of conn.guard.list()) {
      if (run.wi === ref || run.lane.slug === ref) {
        matches.push({ hub, wi: run.wi });
      }
    }
  }
  return pickUnique(matches, preferredHub);
}

function findRecordedTicket(state: string, ref: string, preferredHub?: string): TicketRef | undefined {
  const matches: TicketRef[] = [];
  for (const row of readTicketSessions(state)) {
    if (row.wi === ref) matches.push({ hub: row.hub, wi: row.wi });
  }
  return pickUnique(matches, preferredHub);
}

async function findHubTicket(
  ref: string,
  hubs: ReadonlyMap<string, TicketLookupHub>,
  cwd?: string,
  preferredHub?: string,
): Promise<TicketRef | undefined> {
  const hash = ref.indexOf('#');
  const slugProject = hash > 0 ? ref.slice(0, hash) : undefined;
  let candidates = [...hubs.entries()];
  if (slugProject && cwd) {
    const byProject = candidates.filter(([, conn]) => conn.projectsAt?.(cwd).includes(slugProject));
    if (byProject.length) candidates = byProject;
  }
  const found = await Promise.all(candidates.map(async ([hub, conn]) => {
    if (!conn.client) return undefined;
    try {
      const item = await conn.client.getWorkItem(ref);
      return item?.id ? { hub, wi: item.id } : undefined;
    } catch {
      return undefined;
    }
  }));
  return pickUnique(found.filter((row): row is TicketRef => row !== undefined), preferredHub);
}

export async function resolveStartTicket(input: ResolveStartInput): Promise<TicketRef | undefined> {
  if (input.inStep) return input.step;
  const ref = input.aboutWi?.trim() ?? '';
  if (ref) {
    const preferredHub = preferredHubOf(input.project);
    const local = findLocalTicket(ref, input.hubs, preferredHub);
    if (local) return local;
    const recorded = findRecordedTicket(input.state, ref, preferredHub);
    if (recorded) return recorded;
    return findHubTicket(ref, input.hubs, input.cwd, preferredHub);
  }
  const held = heldTicketsForSession(input.state, input.starter, input.hubs, input.heir);
  return held.length === 1 ? held[0] : undefined;
}
