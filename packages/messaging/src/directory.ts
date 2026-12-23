import { normalize } from 'node:path';
import { agentIdMatches, canonicalAgentAddress, parseAddress, parseSendTarget } from '@polyforge/contract';
import type { DirectoryActor, Member, MemberFilter, MemberResolution, MemberSelector } from './mailbox/model.ts';

export const DefaultChannel = 'default';
export const TicketChannelPrefix = 'wi:';

export type DirectorySession = {
  id: string;
  harness: string;
  cwd: string;
  title?: string;
  archived?: boolean;
  inFlight?: boolean;
  model?: string;
  state?: string;
  workspace?: string;
  workspaceState?: 'active' | 'disabled' | 'deleted';
  butler?: { cell: string; project: string; generation: number; wi?: string };
  dispatch?: 'step';
  kind?: string;
  nonSession?: boolean;
};
export type DirectoryMapping = {
  cell: string;
  workspace: string;
  projects: readonly string[];
  disabled?: boolean;
  deleted?: boolean;
};
export type DirectoryLedgerEntry = { seq: number; change: { kind: string; settings?: unknown } };
export type DirectoryMemberFile = {
  agents: Readonly<Record<string, string>>;
  butler?: string;
  woken?: Readonly<Record<string, { session: string; live?: boolean }>>;
};
export type DirectoryExecution = {
  cell: string;
  project: string;
  wi: string;
  status: string;
  step?: string;
  round?: number;
  session?: string;
  ledger?: readonly DirectoryLedgerEntry[];
  workspace?: string;
  harness?: string;
  model?: string;
  state?: string;
  members?: DirectoryMemberFile;
};
export type DirectoryButler = {
  cell: string;
  project: string;
  generation: number;
  wi: string;
  session?: string;
  state: string;
  harness?: string;
  model?: string;
  workspace?: string;
};
export type DirectoryInput = {
  sessions?: readonly DirectorySession[];
  mappings?: readonly DirectoryMapping[];
  executions?: readonly DirectoryExecution[];
  butlers?: readonly DirectoryButler[];
};
export type DirectoryContribution = Pick<DirectoryInput, 'mappings' | 'executions' | 'butlers'> & { cell: string };

export interface Directory {
  list(actor: DirectoryActor, filter?: MemberFilter): Member[];
  resolve(actor: DirectoryActor, selector: string | MemberSelector | { to?: string; member?: string; channel?: string }): MemberResolution;
}

const cleanPath = (path: string) => normalize(path);
const contains = (root: string, path: string) => {
  const r = cleanPath(root);
  const p = cleanPath(path);
  return p === r || p.startsWith(r.endsWith('/') ? r : `${r}/`);
};
const openRun = (status: string) => status === 'active' || status === 'needs_owner';

export function ticketChannel(cell: string, project: string, wi: string, anchor: number): string {
  return `${TicketChannelPrefix}${encodeURIComponent(cell)}/${encodeURIComponent(project)}/${encodeURIComponent(wi)}@${anchor}`;
}

/** The frozen ledger anchor for a run's channel: run.opened or the latest reclaim that carried settings. */
export function runAnchor(ledger: readonly DirectoryLedgerEntry[] | undefined): number | undefined {
  let anchor: number | undefined;
  for (const entry of ledger ?? []) {
    if (!Number.isSafeInteger(entry.seq) || entry.seq < 1) continue;
    if (entry.change.kind === 'run.opened') anchor = entry.seq;
    else if (entry.change.kind === 'run.resumed' && entry.change.settings !== undefined) anchor = entry.seq;
  }
  return anchor;
}

function workspaceOf(path: string, mappings: readonly DirectoryMapping[]): string | undefined {
  let best = '';
  for (const mapping of mappings) {
    if (!contains(mapping.workspace, path)) continue;
    if (mapping.workspace.length > best.length) best = mapping.workspace;
  }
  return best === '' ? undefined : best;
}

function mappingFor(mappings: readonly DirectoryMapping[], cell: string, project: string): DirectoryMapping | undefined {
  return mappings.find(mapping => mapping.cell === cell && mapping.projects.includes(project));
}

function mappingAvailable(mapping: DirectoryMapping | undefined): mapping is DirectoryMapping {
  return mapping !== undefined && !mapping.disabled && !mapping.deleted;
}

function visible(actor: DirectoryActor, member: Member): boolean {
  if (actor.kind === 'user' || actor.kind === 'session') return true;
  if (member.scope.project === undefined || member.scope.project !== actor.project) return false;
  if (actor.kind === 'step') return actor.cell === undefined || member.scope.cell === undefined || member.scope.cell === actor.cell;
  return member.scope.cell === actor.cell;
}

function uniqueMembers(members: readonly Member[]): Member[] {
  const out: Member[] = [];
  const seen = new Set<string>();
  for (const member of members) {
    const key = JSON.stringify([member.address, member.role, member.member, member.generation, member.dispatch?.session, member.dispatch?.step, member.dispatch?.round]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(member);
  }
  return out;
}

function dedupeAddress(members: readonly Member[]): Member[] {
  const out: Member[] = [];
  const seen = new Set<string>();
  for (const member of members) {
    const key = JSON.stringify([member.address, member.role, member.generation, member.dispatch?.step, member.dispatch?.round, member.dispatch?.session]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(member);
  }
  return out;
}

function buildMembers(input: DirectoryInput, includeArchived: boolean): Member[] {
  const mappings = input.mappings ?? [];
  const executions = input.executions ?? [];
  const sessions = input.sessions ?? [];
  const byId = new Map(sessions.map(session => [session.id, session]));
  const rows: Member[] = [];
  const sessionWorkspace = (session: DirectorySession) => {
    if (session.workspace !== undefined) return cleanPath(session.workspace);
    return workspaceOf(session.cwd, mappings) ?? cleanPath(session.cwd);
  };
  const sessionUnavailable = (session: DirectorySession) => {
    if (session.workspaceState === 'disabled' || session.workspaceState === 'deleted') return true;
    const ws = sessionWorkspace(session);
    return mappings.some(mapping => (mapping.disabled || mapping.deleted) && cleanPath(mapping.workspace) === ws);
  };
  const projectForSession = (_session: DirectorySession, ws: string): { cell: string; project: string } | undefined => {
    const matches = new Map<string, { cell: string; project: string }>();
    for (const execution of executions) {
      if (!openRun(execution.status)) continue;
      const mapping = mappingFor(mappings, execution.cell, execution.project);
      if (!mappingAvailable(mapping)) continue;
      if (!mapping.projects.includes(execution.project) || !contains(mapping.workspace, ws)) continue;
      matches.set(`${execution.cell}\0${execution.project}`, { cell: execution.cell, project: execution.project });
    }
    return matches.size === 1 ? [...matches.values()][0] : undefined;
  };

  const ticketRows: Member[] = [];
  const stepSessions = new Set<string>();
  const openByProject = new Map<string, DirectoryExecution[]>();
  const openByTicket = new Map<string, DirectoryExecution>();
  for (const execution of executions) {
    if (!openRun(execution.status)) continue;
    const mapping = mappingFor(mappings, execution.cell, execution.project);
    if (!mappingAvailable(mapping)) continue;
    const anchor = runAnchor(execution.ledger);
    if (anchor === undefined) continue;
    const workspace = cleanPath(execution.workspace ?? mapping.workspace);
    const channel = ticketChannel(execution.cell, execution.project, execution.wi, anchor);
    const key = `${execution.cell}\0${execution.project}`;
    const list = openByProject.get(key) ?? [];
    list.push(execution);
    openByProject.set(key, list);
    const ticketKey = `${key}\0${execution.wi}`;
    if (!openByTicket.has(ticketKey)) openByTicket.set(ticketKey, execution);
    const memberFile = execution.members;
    if (!memberFile) continue;
    for (const [step, fixedId] of Object.entries(memberFile.agents)) {
      let address;
      try { address = canonicalAgentAddress(fixedId); } catch { continue; }
      const current = execution.step === step && execution.session ? execution.session : undefined;
      const woken = current === undefined ? memberFile.woken?.[step] : undefined;
      const sessionId = current ?? woken?.session;
      const session = sessionId ? byId.get(sessionId) : undefined;
      const model = (current ? execution.model : undefined) ?? session?.model;
      const state = current ? (execution.state ?? (execution.status === 'active' ? 'running' : execution.status))
        : woken ? (woken.live === false ? 'idle' : 'running') : 'idle';
      const member: Member = {
        address, role: 'step', channel,
        member: step,
        ...(session?.title && { title: session.title }),
        workspace: session?.workspace ? cleanPath(session.workspace) : workspace,
        harness: session?.harness ?? execution.harness ?? 'pi',
        ...(model && { model }),
        state,
        scope: { cell: execution.cell, project: execution.project, wi: execution.wi, anchor },
        ...(sessionId && { dispatch: { step, round: current ? execution.round ?? 0 : 0, session: sessionId } }),
      };
      ticketRows.push(member);
      if (sessionId) stepSessions.add(sessionId);
    }
  }
  const stepAddresses = new Set(ticketRows.map(row => row.address));

  for (const session of sessions) {
    if (session.nonSession || session.dispatch === 'step' || session.kind === 'butler' || session.kind === 'workflow' || session.butler) continue;
    if (stepSessions.has(session.id)) continue;
    if (session.archived && !includeArchived) continue;
    if (sessionUnavailable(session)) continue;
    let address;
    try { address = canonicalAgentAddress(session.id); } catch { continue; }
    if (stepAddresses.has(address)) continue;
    const ws = sessionWorkspace(session);
    const project = projectForSession(session, ws);
    rows.push({
      address, role: 'session', channel: DefaultChannel,
      ...(session.title && { title: session.title }),
      workspace: ws, harness: session.harness,
      ...(session.model && { model: session.model }),
      state: session.state ?? (session.inFlight ? 'running' : 'idle'),
      scope: { ...(project?.cell && { cell: project.cell }), ...(project?.project && { project: project.project }) },
    });
  }

  const butlerMap = new Map<string, { butler: DirectoryButler; session?: DirectorySession }>();
  for (const butler of input.butlers ?? []) {
    if (!Number.isSafeInteger(butler.generation) || butler.generation < 1) continue;
    const explicit = butler.session ? byId.get(butler.session) : undefined;
    const byKey = sessions.find(session => session.butler?.cell === butler.cell && session.butler?.project === butler.project &&
      session.butler?.wi === butler.wi &&
      session.butler?.generation === butler.generation && (session.kind === 'butler' || session.butler !== undefined));
    const session = explicit ?? byKey;
    const key = `${butler.cell}\0${butler.project}\0${butler.wi}`;
    const existing = butlerMap.get(key);
    if (existing && existing.butler.generation >= butler.generation) continue;
    butlerMap.set(key, { butler, ...(session && { session }) });
  }
  for (const [, { butler, session }] of butlerMap) {
    const mapping = mappingFor(mappings, butler.cell, butler.project);
    const execution = openByTicket.get(`${butler.cell}\0${butler.project}\0${butler.wi}`);
    const anchor = runAnchor(execution?.ledger);
    if (!execution || anchor === undefined) continue;
    const sessionId = butler.session ?? session?.id;
    const fixedButler = execution.members?.butler;
    let address: Member['address'] | undefined;
    for (const id of [fixedButler, sessionId]) {
      if (!id || address) continue;
      try { address = canonicalAgentAddress(id); } catch { /* not a public address */ }
    }
    if (!address) continue;
    const model = butler.model ?? session?.model;
    rows.push({
      address, role: 'butler', channel: ticketChannel(butler.cell, butler.project, butler.wi, anchor), member: 'butler',
      workspace: cleanPath(mapping?.workspace ?? execution.workspace ?? butler.workspace ?? session?.workspace ?? session?.cwd ?? ''),
      harness: butler.harness ?? session?.harness ?? 'pi',
      ...(model && { model }),
      state: butler.state, scope: { cell: butler.cell, project: butler.project, wi: butler.wi, anchor },
      generation: butler.generation,
    });
  }
  rows.push(...ticketRows);
  return rows;
}

function matchesFilter(member: Member, filter: MemberFilter): boolean {
  if (filter.channel !== undefined && member.channel !== filter.channel) return false;
  if (filter.role && member.role !== filter.role) return false;
  if (filter.member && member.member !== filter.member) return false;
  if (filter.name && member.title !== filter.name && member.member !== filter.name) return false;
  if (filter.workspace && cleanPath(member.workspace) !== cleanPath(filter.workspace)) return false;
  if (filter.project && member.scope.project !== filter.project) return false;
  if (filter.cell && member.scope.cell !== filter.cell) return false;
  if (filter.wi && member.scope.wi !== filter.wi) return false;
  if (filter.harness && member.harness !== filter.harness) return false;
  if (filter.model && member.model !== filter.model) return false;
  if (filter.state && member.state !== filter.state) return false;
  return true;
}

function publicMember(member: Member): Member {
  return structuredClone(member);
}

export function createDirectory(source: DirectoryInput | (() => DirectoryInput)): Directory {
  const snapshot = typeof source === 'function' ? source : () => source;

  function list(actor: DirectoryActor, filter: MemberFilter = {}): Member[] {
    const rows = buildMembers(snapshot(), filter.includeArchived === true)
      .filter(row => visible(actor, row));
    const narrowed = filter.channel !== undefined || filter.role !== undefined || filter.project !== undefined ||
      filter.cell !== undefined || filter.member !== undefined || filter.name !== undefined || filter.wi !== undefined ||
      filter.workspace !== undefined || filter.harness !== undefined || filter.model !== undefined || filter.state !== undefined;
    const selected = rows.filter(row => {
      if (!matchesFilter(row, filter)) return false;
      return narrowed || row.channel === DefaultChannel;
    });
    const unique = filter.channel !== undefined ? selected : uniqueMembers(selected);
    return unique
      .sort((a, b) => a.channel.localeCompare(b.channel) || a.role.localeCompare(b.role) ||
        a.address.localeCompare(b.address) || (a.member ?? '').localeCompare(b.member ?? ''))
      .map(publicMember);
  }

  function resolve(actor: DirectoryActor, selector: string | MemberSelector | { to?: string; member?: string; channel?: string }): MemberResolution {
    let normalized: MemberSelector;
    if (typeof selector === 'string') {
      const value = selector.trim();
      if (value.startsWith('agent:') || value.startsWith('user:')) normalized = { kind: 'address', address: value };
      else normalized = { kind: 'member', member: value };
    } else if ('kind' in selector && (selector.kind === 'address' || selector.kind === 'member')) {
      normalized = selector;
    } else {
      const parsed = parseSendTarget(selector as { to?: string; member?: string; channel?: string });
      if (!parsed.ok) return { kind: 'unavailable', reason: parsed.reason };
      normalized = parsed.target.kind === 'to'
        ? { kind: 'address', address: parsed.target.address }
        : { kind: 'member', member: parsed.target.member, ...(parsed.target.channel && { channel: parsed.target.channel }) };
    }
    const rows = buildMembers(snapshot(), false).filter(row => visible(actor, row));

    if (normalized.kind === 'address') {
      const parsed = parseAddress(normalized.address);
      if (!parsed) return { kind: 'unavailable', reason: 'invalid-address' };
      if (parsed.kind === 'user') return { kind: 'unavailable', reason: 'not-an-agent' };
      if (parsed.remote) return { kind: 'unavailable', reason: 'remote-unsupported' };
      if (!parsed.short) {
        return uniqueByAddress(rows.filter(row => row.address === parsed.canonical));
      }
      const matched = rows.filter(row => agentIdMatches(parsed.id, row.address.slice('agent:'.length, -'@localhost'.length)));
      return uniqueByAddress(matched);
    }

    const requested = normalized.member.trim();
    if (requested === '') return { kind: 'unavailable', reason: 'not-found' };
    let channel = normalized.channel;
    if (channel === undefined && actor.kind === 'step') {
      const own = rows.find(row => row.role === 'step' && row.dispatch?.session === actor.id &&
        row.scope.project === actor.project && (actor.cell === undefined || row.scope.cell === actor.cell));
      if (own) channel = own.channel;
    } else if (channel === undefined && actor.kind === 'butler' && actor.wi !== undefined) {
      const own = rows.find(row => row.scope.cell === actor.cell && row.scope.project === actor.project &&
        row.scope.wi === actor.wi);
      if (own) channel = own.channel;
    }
    if (channel !== undefined && !rows.some(row => row.channel === channel)) {
      return { kind: 'unavailable', reason: 'not-found' };
    }
    const pool = rows.filter(row => channel === undefined || row.channel === channel);
    const matched = pool.filter(member => {
      if (member.member === requested || member.title === requested) return true;
      return member.role === 'session' &&
        agentIdMatches(requested.toLowerCase(), member.address.slice('agent:'.length, -'@localhost'.length));
    });
    if (matched.length === 0) return { kind: 'unavailable', reason: 'not-found' };
    if (matched.length === 1) return { kind: 'unique', member: publicMember(matched[0]!) };
    return { kind: 'ambiguous', candidates: matched.map(publicMember) };
  }

  return { list, resolve };
}

function uniqueByAddress(members: readonly Member[]): MemberResolution {
  const unique = dedupeAddress(members);
  if (unique.length === 1) return { kind: 'unique', member: publicMember(unique[0]!) };
  if (unique.length > 1) return { kind: 'ambiguous', candidates: unique.map(publicMember) };
  return { kind: 'unavailable', reason: 'not-found' };
}

export type AddressBookEntry = { member: string; address: string; duty: string };

/** A step brief's first heading, or the step id when the brief starts without one. */
export function stepDuty(text: string, fallback: string): string {
  const line = text.split(/\r?\n/u).map(row => row.trim()).find(row => row !== '');
  if (!line) return fallback;
  const heading = /^#+\s+(.+)$/u.exec(line);
  return heading?.[1]?.trim() || fallback;
}

export function addressBook(entries: readonly AddressBookEntry[]): string {
  if (!entries.length) return '';
  const rows = entries.map(entry => `| ${entry.member} | ${entry.address} | ${entry.duty.replaceAll('|', '\\|')} |`);
  return ['## 地址簿', '', '| 成员 | 地址 | 职责 |', '| --- | --- | --- |', ...rows].join('\n');
}
