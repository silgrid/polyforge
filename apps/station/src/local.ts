import {
  canonicalAgentAddress, OwnerLocalAddress, parseAddress, parseSendTarget,
} from '@polyforge/contract';
import type { Claims, Identity } from '@polyforge/contract/host';
import { PfError } from '@polyforge/kernel';
import {
  butlerAddress, localAddress,
  type Directory, type DirectoryActor, type LocalActor, type LocalAddress, type LocalMailbox, type LocalMessageStatus,
  type LocalSendResult, type MailDispatch, type MailPrincipal, type Member, type MemberFilter, type MemberResolution,
  type MemberRole, type Message, type Project, type Query, type createMailbox,
} from '@polyforge/messaging';
import type { StationServices } from './services.ts';

export type LocalServices = { directory: Directory; mailbox: ReturnType<typeof createMailbox>; machines?: (cell?: string) => readonly string[] };

export type LocalActorContext = {
  kind: 'user' | 'session' | 'step' | 'butler';
  actor: LocalActor;
  directoryActor: DirectoryActor;
  address: LocalAddress;
  session?: string;
  scope?: Project;
  dispatch?: MailDispatch;
  generation?: number;
  workItem?: string;
  step?: string;
  cell?: string;
  fixture?: boolean;
};

export type LocalSelf = {
  kind: LocalActorContext['kind'];
  role: 'user' | MemberRole;
  address: string;
  session?: string;
  member?: string;
  channel?: string;
  title?: string;
  workspace?: string;
  harness?: string;
  model?: string;
  state?: string;
  scope?: Member['scope'];
  dispatch?: MailDispatch;
  generation?: number;
};

export type LocalSendInput = {
  to?: unknown; member?: unknown; channel?: unknown; text?: unknown; aboutWi?: unknown; inputId?: unknown;
};

function userContext(cell?: string): LocalActorContext {
  return {
    kind: 'user', actor: { kind: 'user' }, directoryActor: { kind: 'user' },
    address: OwnerLocalAddress, ...(cell && { cell }),
  };
}

function sessionContext(id: string, cell?: string): LocalActorContext {
  return {
    kind: 'session', session: id, address: `session:${id}` as LocalAddress,
    actor: { kind: 'agent', address: `session:${id}` as LocalAddress },
    directoryActor: { kind: 'session', id }, ...(cell && { cell }),
  };
}

type StepInput = { session: string; scope: Project; cell?: string; wi?: string; step?: string; round?: number; dispatch?: MailDispatch };
type ButlerInput = { session: string; scope: Project; generation?: number; wi?: string };

function stepContext(input: StepInput): LocalActorContext {
  const cell = input.cell ?? input.scope.hub;
  const dispatch = input.dispatch ?? { session: input.session, ...(input.step && { step: input.step }), ...(input.round !== undefined && { round: input.round }) };
  return {
    kind: 'step', address: `session:${input.session}` as LocalAddress,
    actor: { kind: 'step', address: `session:${input.session}` as LocalAddress, dispatch },
    directoryActor: { kind: 'step', id: input.session, cell, project: input.scope.project, ...(input.wi && { wi: input.wi }) },
    session: input.session, scope: input.scope, dispatch, cell,
    ...(input.wi && { workItem: input.wi }), ...(input.step && { step: input.step }),
  };
}

function butlerContext(input: ButlerInput): LocalActorContext {
  return {
    kind: 'butler', address: `session:${input.session}` as LocalAddress,
    actor: { kind: 'butler', address: `session:${input.session}` as LocalAddress, ...(input.generation !== undefined && { generation: input.generation }) },
    directoryActor: { kind: 'butler', cell: input.scope.hub, project: input.scope.project,
      ...(input.wi !== undefined && { wi: input.wi }), ...(input.generation !== undefined && { generation: input.generation }) },
    session: input.session, scope: input.scope, cell: input.scope.hub, ...(input.generation !== undefined && { generation: input.generation }),
    ...(input.wi !== undefined && { workItem: input.wi }),
  };
}

export { userContext as localUserContext, stepContext as localStepContext, butlerContext as localButlerContext };

export function scenarioLocalContext(scope: Project, caller: { kind: string; session?: string; step?: string; round?: number; wi?: string }): LocalActorContext {
  if (caller.kind === 'user') return userContext(scope.hub);
  if (caller.kind === 'step') return { ...stepContext({ session: caller.session ?? 'fixture', scope, wi: caller.wi ?? 'fixture', step: caller.step ?? 'work', round: caller.round ?? 1 }), fixture: true };
  if (caller.kind === 'butler') return { ...butlerContext({ session: caller.session ?? 'fixture', scope, generation: 1, ...(caller.wi && { wi: caller.wi }) }), fixture: true };
  throw new PfError('AUTH-403', 'Local messages serve user, step and butler callers.');
}

export function stationSessionID(services: StationServices, headers: Readonly<Record<string, string>>): string | undefined {
  const marker = (headers['x-pf-station-session'] ?? '').trim();
  if (marker === '') return undefined;
  const session = services.sessions.store.sessions.get(marker);
  if (!session || !services.sessions.hosts.has(marker) || session.dispatch === 'step' || session.kind === 'butler' || session.kind === 'workflow' || session.butler) {
    throw new PfError('AUTH-403', 'Invalid station session marker.');
  }
  return marker;
}

export function formalParty(scope: Project, kind: 'step' | 'butler', session?: string, wi?: string): { principal: MailPrincipal; address: LocalAddress; session?: string; wi?: string } {
  const principal: MailPrincipal = kind === 'step' ? { kind: 'step', session: session! } : { kind: 'butler', ...(wi && { wi }) };
  const address: LocalAddress = kind === 'step' ? `session:${session}` as LocalAddress : butlerAddress(scope);
  return { principal, address, ...(kind === 'step' ? { session } : {}), ...(kind === 'butler' && wi && { wi }) };
}

function stepClaims(services: StationServices, claims: Claims): LocalActorContext {
  if (!claims.cell || !claims.project || !claims.wi || !claims.session || !claims.step) throw new PfError('AUTH-403', 'Step dispatch is incomplete.');
  const connection = services.hubs.get(claims.cell);
  const run = connection?.guard.list().find(row => row.wi === claims.wi);
  const session = services.sessions.store.sessions.get(claims.session);
  if (!connection || !run || !session || session.archived || run.status !== 'active' || run.awaiting !== 'session' ||
      run.lane.project !== claims.project || run.session !== claims.session || run.step !== claims.step || run.round !== claims.round) {
    throw new PfError('AUTH-403', 'Step dispatch is not active.');
  }
  return stepContext({
    session: claims.session, scope: { hub: claims.cell, project: claims.project }, cell: claims.cell,
    wi: claims.wi, step: claims.step, round: claims.round, dispatch: { step: claims.step, round: claims.round, session: claims.session },
  });
}

function butlerClaims(services: StationServices, claims: Claims): LocalActorContext {
  if (!claims.cell || !claims.project || !claims.session) throw new PfError('AUTH-403', 'Butler dispatch is incomplete.');
  const connection = services.hubs.get(claims.cell);
  const session = services.sessions.store.sessions.get(claims.session);
  const wi = claims.wi || undefined;
  const projects = connection?.projects as (NonNullable<typeof connection>['projects'] & { rowFor?: NonNullable<typeof connection>['projects']['rowFor'] }) | undefined;
  const row = projects?.rowFor ? projects.rowFor(claims.project, wi) : wi === undefined ? projects?.rows.get(claims.project) : undefined;
  if (!connection || !session || !session.butler || !services.sessions.hosts.has(claims.session) ||
      session.butler.cell !== claims.cell || session.butler.project !== claims.project ||
      (session.butler.wi ?? undefined) !== wi ||
      session.butler.generation !== claims.spawnN || !row || row.view().sessionId !== claims.session) {
    throw new PfError('AUTH-403', 'Butler dispatch is not active.');
  }
  return butlerContext({ session: claims.session, scope: { hub: claims.cell, project: claims.project }, generation: claims.spawnN, ...(wi && { wi }) });
}

export function stationLocalContext(services: StationServices, identity: Identity,
  headers: Readonly<Record<string, string>>): LocalActorContext {
  if (identity.kind === 'step') return stepClaims(services, identity.claims);
  if (identity.kind === 'butler') return butlerClaims(services, identity.claims);
  if (identity.kind !== 'user') throw new PfError('AUTH-403', 'Local operations do not serve this identity.');
  const marker = stationSessionID(services, headers);
  const cell = identity.profile || 'default';
  return marker === undefined ? userContext(cell) : sessionContext(marker, cell);
}

function actorView(ctx: LocalActorContext): { address: string; session?: string } {
  if (!ctx.session) return { address: OwnerLocalAddress };
  const session = ctx.session;
  try { return { address: canonicalAgentAddress(session), session }; }
  catch {
    if (ctx.fixture) return { address: `agent:${session}@localhost`, session };
    throw new PfError('CORE-400', 'Invalid agent address.');
  }
}

export function localSelf(svc: LocalServices, ctx: LocalActorContext): LocalSelf {
  const view = actorView(ctx);
  if (!ctx.session) return { kind: 'user', role: 'user', address: OwnerLocalAddress };
  const role: MemberRole = ctx.kind === 'step' ? 'step' : ctx.kind === 'butler' ? 'butler' : 'session';
  const members = svc.directory.list(ctx.directoryActor, { role, includeArchived: true });
  const found = members.find(member => member.address === view.address &&
    (ctx.kind !== 'step' || member.dispatch?.session === ctx.session && member.dispatch?.step === ctx.step) &&
    (ctx.kind !== 'butler' || ctx.generation === undefined || member.generation === ctx.generation));
  return {
    kind: ctx.kind, role: found?.role ?? role, address: view.address, session: view.session,
    ...(found && {
      ...(found.member && { member: found.member }), channel: found.channel, ...(found.title && { title: found.title }),
      workspace: found.workspace, harness: found.harness, ...(found.model && { model: found.model }), state: found.state,
      scope: found.scope, ...(found.dispatch && { dispatch: found.dispatch }),
    }),
    ...(ctx.scope && !found && { scope: { cell: ctx.scope.hub, project: ctx.scope.project } }),
    ...(ctx.dispatch && { dispatch: ctx.dispatch }),
    ...(ctx.generation !== undefined && { generation: ctx.generation }),
  };
}

const filterKeys: Record<string, keyof MemberFilter> = {
  channel: 'channel', role: 'role', member: 'member', name: 'name', workspace: 'workspace', project: 'project',
  cell: 'cell', wi: 'wi', harness: 'harness', model: 'model', state: 'state',
};

export function localFilter(query: { get(name: string): string | null }): MemberFilter {
  const filter: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(filterKeys)) {
    const value = query.get(key);
    if (value !== null && value.trim() !== '') filter[field] = value.trim();
  }
  if (typeof filter.role === 'string' && !['session', 'step', 'butler'].includes(filter.role)) {
    throw new PfError('CORE-400', 'Invalid agent role.');
  }
  const all = query.get('all') ?? query.get('includeArchived');
  if (all === 'true') filter.includeArchived = true;
  return filter as MemberFilter;
}

export function localList(svc: LocalServices, ctx: LocalActorContext, filter: MemberFilter): Member[] {
  return svc.directory.list(ctx.directoryActor, filter);
}

function machinesFor(svc: LocalServices, ctx: LocalActorContext): readonly string[] {
  return svc.machines?.(ctx.cell ?? ctx.scope?.hub) ?? [];
}

function normalizeTarget(svc: LocalServices, ctx: LocalActorContext, value: string): string {
  const target = parseAddress(value);
  if (target?.kind === 'agent' && target.remote && machinesFor(svc, ctx).includes(target.machine)) {
    return `agent:${target.id}@localhost`;
  }
  return value;
}

export function localShow(svc: LocalServices, ctx: LocalActorContext, input: { to?: string; member?: string; channel?: string }): MemberResolution {
  const parsed = parseSendTarget(input);
  if (!parsed.ok) return { kind: 'unavailable', reason: parsed.reason };
  return svc.directory.resolve(ctx.directoryActor, parsed.target.kind === 'to'
    ? { kind: 'address', address: normalizeTarget(svc, ctx, parsed.target.address) }
    : parsed.target);
}

function resolutionError(resolution: MemberResolution): Member {
  if (resolution.kind === 'unique') return resolution.member;
  if (resolution.kind === 'ambiguous') {
    const names = resolution.candidates.map(member => member.address).join(', ');
    throw new PfError('CORE-409', `Ambiguous local member; choose one address: ${names}`);
  }
  switch (resolution.reason) {
    case 'invalid-address': throw new PfError('CORE-400', 'Invalid agent address.');
    case 'not-an-agent': throw new PfError('CORE-400', 'Expected an agent address.');
    case 'remote-unsupported': throw new PfError('CORE-409', 'Remote agent addresses are not supported for local mail.');
    case 'missing-target': throw new PfError('CORE-400', 'One of --to or --member is required.');
    case 'exclusive-targets': throw new PfError('CORE-400', '--to and --member cannot be used together.');
    case 'not-found': throw new PfError('CORE-404', 'No local agent matches the selector.');
    default: throw new PfError('CORE-409', `Local agent is unavailable (${resolution.reason}).`);
  }
}

function butlerTarget(value: string, ctx: LocalActorContext): string {
  const slash = value.indexOf('/');
  if (slash < 0) throw new PfError('CORE-400', 'Invalid mailbox address.');
  const cell = value.slice('butler:'.length, slash);
  const project = value.slice(slash + 1);
  if (ctx.kind === 'step' || ctx.kind === 'butler') {
    if (!ctx.scope || ctx.scope.hub !== cell || ctx.scope.project !== project) throw new PfError('AUTH-403', 'Mailbox out of scope.');
  }
  return value;
}

async function resolveTarget(svc: LocalServices, ctx: LocalActorContext, input: { to?: unknown; member?: unknown; channel?: unknown }): Promise<string> {
  const parsed = parseSendTarget({
    ...(typeof input.to === 'string' && { to: input.to }),
    ...(typeof input.member === 'string' && { member: input.member }),
    ...(typeof input.channel === 'string' && { channel: input.channel }),
  });
  if (!parsed.ok) throw new PfError('CORE-400', parsed.message);
  if (parsed.target.kind === 'member') {
    const resolution = svc.directory.resolve(ctx.directoryActor, parsed.target);
    return resolutionError(resolution).address;
  }
  let to = parsed.target.address;
  if (to === 'owner') throw new PfError('CORE-400', 'Use user:owner@localhost for ordinary human mail.');
  if (to.startsWith('agent:')) {
    to = normalizeTarget(svc, ctx, to);
    return resolutionError(svc.directory.resolve(ctx.directoryActor, { kind: 'address', address: to })).address;
  }
  if (to.startsWith('butler:')) return butlerTarget(to, ctx);
  if (to.startsWith('session:')) {
    if (!localAddress(to)) throw new PfError('CORE-400', 'Invalid mailbox address.');
    let canonical: string;
    try { canonical = canonicalAgentAddress(to.slice('session:'.length)); }
    catch { throw new PfError('CORE-400', 'Invalid agent address.'); }
    return resolutionError(svc.directory.resolve(ctx.directoryActor, { kind: 'address', address: canonical })).address;
  }
  const addr = parseAddress(to);
  if (addr?.kind === 'user' && addr.domain === 'aihub') throw new PfError('CORE-409', 'AIHub user addresses are not local mailboxes.');
  if (addr?.kind === 'user') {
    if (ctx.kind === 'step' || ctx.kind === 'butler') throw new PfError('AUTH-403', 'Mailbox out of scope.');
    return OwnerLocalAddress;
  }
  throw new PfError('CORE-400', 'Invalid mailbox address.');
}

function sendText(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw new PfError('CORE-400', 'Invalid message text.');
  return value;
}

export async function localSend(svc: LocalServices, ctx: LocalActorContext, input: LocalSendInput): Promise<LocalSendResult> {
  const to = await resolveTarget(svc, ctx, input);
  const text = sendText(input.text);
  const ref = typeof input.aboutWi === 'string' && input.aboutWi.trim() !== '' ? { wi: input.aboutWi.trim() } : undefined;
  const box: LocalMailbox = svc.mailbox.local(ctx.actor);
  return box.send({
    to, text, ...(ref && { ref }),
    ...(typeof input.inputId === 'string' && input.inputId !== '' && { inputId: input.inputId }),
    ...(ctx.scope && (ctx.kind === 'step' || ctx.kind === 'butler') && { scope: ctx.scope }),
    ...(ctx.workItem && { workItem: ctx.workItem }), ...(ctx.step && { step: ctx.step }),
    ...((ctx.cell ?? ctx.scope?.hub) && { cell: ctx.cell ?? ctx.scope?.hub }),
  });
}

export async function localReply(svc: LocalServices, ctx: LocalActorContext, input: { id?: unknown; text?: unknown }): Promise<LocalSendResult> {
  if (typeof input.id !== 'string' || input.id.trim() === '') throw new PfError('CORE-400', 'Expected message id.');
  const text = sendText(input.text);
  return svc.mailbox.local(ctx.actor).reply(input.id.trim(), { text });
}

export async function localInbox(svc: LocalServices, ctx: LocalActorContext, query: Query): Promise<Message[]> {
  const rows = await svc.mailbox.local(ctx.actor).inbox(query);
  if (ctx.kind === 'butler' && ctx.workItem) {
    return rows.filter(message => (message.workItem ?? message.ref?.wi) === ctx.workItem);
  }
  return rows;
}

export async function localStatus(svc: LocalServices, ctx: LocalActorContext, id: unknown): Promise<LocalMessageStatus> {
  if (typeof id !== 'string' || id.trim() === '') throw new PfError('CORE-400', 'Expected message id.');
  return svc.mailbox.local(ctx.actor).status(id.trim());
}

export type LocalAction = 'self' | 'list' | 'show' | 'send' | 'reply' | 'inbox' | 'status';

export function showSelector(query: { get(name: string): string | null }): { to?: string; member?: string; channel?: string } {
  return {
    ...(query.get('to') !== null && { to: query.get('to')! }),
    ...(query.get('member') !== null && { member: query.get('member')! }),
    ...(query.get('channel') !== null && { channel: query.get('channel')! }),
  };
}

export function inboxQuery(query: { get(name: string): string | null }): Query {
  return {
    ...(query.get('since') && { since: query.get('since')! }),
    ...(query.get('unread') === 'true' && { unread: true }),
  };
}

export async function localAction(svc: LocalServices, ctx: LocalActorContext, action: LocalAction,
  input: { body?: LocalSendInput & { id?: unknown; text?: unknown }; query?: { get(name: string): string | null } } = {}): Promise<unknown> {
  const query = input.query;
  const body = input.body ?? {};
  switch (action) {
    case 'self': return localSelf(svc, ctx);
    case 'list': return localList(svc, ctx, query ? localFilter(query) : {});
    case 'show': return localShow(svc, ctx, query ? showSelector(query) : {});
    case 'send': return localSend(svc, ctx, body);
    case 'reply': return localReply(svc, ctx, body);
    case 'inbox': return localInbox(svc, ctx, query ? inboxQuery(query) : {});
    case 'status': return localStatus(svc, ctx, query?.get('id') ?? undefined);
  }
}
