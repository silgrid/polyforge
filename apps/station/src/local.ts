import {
  canonicalAgentAddress, OwnerLocalAddress, parseAddress, parseSendTarget, type SendTargetInput,
} from '@polyforge/contract';
import type { Claims, Identity } from '@polyforge/contract/host';
import { asPfError, errorText, PfError } from '@polyforge/kernel';
import {
  butlerAddress, localAddress,
  type Directory, type DirectoryActor, type LocalActor, type LocalAddress, type LocalMailbox, type LocalMessageStatus,
  type LocalSendInput as SendInput, type LocalSendResult, type MailDispatch, type MailPrincipal, type Member, type MemberFilter, type MemberResolution,
  type MemberRole, type Message, type Project, type Query, type createMailbox,
} from '@polyforge/messaging';
import type { PostOffice } from '@polyforge/messaging/station';
import type { StationServices } from './services.ts';

/** `office` carries letters to and from other hosts; an assembly without it has its own mailboxes only. */
export type LocalServices = { directory: Directory; mailbox: ReturnType<typeof createMailbox>; office?: PostOffice };
/** A letter's receipt: `to` is a mailbox here, or the address at AIHub it went to. */
export type LetterResult = Omit<LocalSendResult, 'from' | 'to'> & { from: string; to: string };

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
  /** The AIHub connection the caller named (`--profile`), where it named one. */
  profile?: string;
  fixture?: boolean;
};

export type LocalSelf = {
  kind: LocalActorContext['kind'];
  role: 'user' | MemberRole;
  address: string;
  session?: string;
  member?: string;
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
  to?: unknown; member?: unknown; wi?: unknown; project?: unknown; workspace?: unknown; text?: unknown; aboutWi?: unknown; inputId?: unknown;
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

type StepInput = { session: string; scope: Project; cell?: string; wi: string; step?: string; round?: number; dispatch?: MailDispatch; address?: LocalAddress };
type ButlerInput = { session: string; scope: Project; generation?: number; wi?: string };

function stepContext(input: StepInput): LocalActorContext {
  const cell = input.cell ?? input.scope.hub;
  const dispatch = input.dispatch ?? { session: input.session, ...(input.step && { step: input.step }), ...(input.round !== undefined && { round: input.round }) };
  const address = input.address ?? `session:${input.session}` as LocalAddress;
  return {
    kind: 'step', address,
    actor: { kind: 'step', address, dispatch },
    directoryActor: { kind: 'step', id: input.session, cell, project: input.scope.project, wi: input.wi },
    session: input.session, scope: input.scope, dispatch, cell,
    workItem: input.wi, ...(input.step && { step: input.step }),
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

/** A device reads what the host user does, of the pages it reaches at all. */
export function scenarioLocalContext(scope: Project, caller: { kind: string; session?: string; step?: string; round?: number; wi?: string }): LocalActorContext {
  if (caller.kind === 'user' || caller.kind === 'device') return userContext(scope.hub);
  if (caller.kind === 'step') return { ...stepContext({ session: caller.session ?? 'fixture', scope, wi: caller.wi ?? 'fixture', step: caller.step ?? 'work', round: caller.round ?? 1 }), fixture: true };
  if (caller.kind === 'butler') return { ...butlerContext({ session: caller.session ?? 'fixture', scope, generation: 1, ...(caller.wi && { wi: caller.wi }) }), fixture: true };
  throw new PfError('AUTH-403', 'Local messages serve user, device, step and butler callers.');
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
  const view = connection?.guard.view?.(claims.session);
  if (!connection || !run || !view || !session || session.archived || run.status !== 'active' ||
      run.lane.project !== claims.project || view.wi !== claims.wi || view.step !== claims.step) {
    throw new PfError('AUTH-403', 'Step dispatch is not active.');
  }
  const fixed = connection.memberMailbox?.fixedStep?.(claims.session);
  return stepContext({
    session: claims.session, scope: { hub: claims.cell, project: claims.project }, cell: claims.cell,
    wi: claims.wi, step: view.step, round: view.round, dispatch: { step: view.step, round: view.round, session: claims.session },
    ...(fixed && { address: fixed }),
  });
}

function butlerClaims(services: StationServices, claims: Claims): LocalActorContext {
  const { wi } = claims;
  if (!claims.cell || !claims.project || !claims.session || !wi) throw new PfError('AUTH-403', 'Butler dispatch is incomplete.');
  const connection = services.hubs.get(claims.cell);
  const session = services.sessions.store.sessions.get(claims.session);
  const row = connection?.projects.rowFor(claims.project, wi);
  if (!connection || !session || !session.butler || !services.sessions.hosts.has(claims.session) ||
      session.butler.cell !== claims.cell || session.butler.project !== claims.project ||
      session.butler.wi !== wi ||
      session.butler.generation !== claims.spawnN || !row || row.view().sessionId !== claims.session) {
    throw new PfError('AUTH-403', 'Butler dispatch is not active.');
  }
  return butlerContext({ session: claims.session, scope: { hub: claims.cell, project: claims.project }, generation: claims.spawnN, wi });
}

export function stationLocalContext(services: StationServices, identity: Identity,
  headers: Readonly<Record<string, string>>): LocalActorContext {
  if (identity.kind === 'step') return stepClaims(services, identity.claims);
  if (identity.kind === 'butler') return butlerClaims(services, identity.claims);
  if (identity.kind !== 'user') throw new PfError('AUTH-403', 'Local operations do not serve this identity.');
  const marker = stationSessionID(services, headers);
  const cell = identity.profile || 'default';
  return { ...marker === undefined ? userContext(cell) : sessionContext(marker, cell), ...(identity.profile && { profile: identity.profile }) };
}

function actorView(ctx: LocalActorContext): { address: string; session?: string } {
  if (!ctx.session) return { address: OwnerLocalAddress };
  const session = ctx.session;
  try {
    const raw = ctx.address.startsWith('session:') ? ctx.address.slice('session:'.length) : session;
    return { address: canonicalAgentAddress(raw), session };
  } catch {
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
      ...(found.member && { member: found.member }), ...(found.title && { title: found.title }),
      workspace: found.workspace, harness: found.harness, ...(found.model && { model: found.model }), state: found.state,
      scope: found.scope, ...(found.dispatch && { dispatch: found.dispatch }),
    }),
    ...(ctx.scope && !found && { scope: { cell: ctx.scope.hub, project: ctx.scope.project } }),
    ...(ctx.dispatch && { dispatch: ctx.dispatch }),
    ...(ctx.generation !== undefined && { generation: ctx.generation }),
  };
}

const filterKeys: Record<string, keyof MemberFilter> = {
  role: 'role', member: 'member', name: 'name', workspace: 'workspace', project: 'project',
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

/**
 * An agent of `pf agent list`. One of this host has the directory's fields; one of another host, its AIHub's: its owner
 * and host by name, and no workspace or state, which are not told there.
 */
export type ListedAgent = Omit<Member, 'address' | 'workspace' | 'harness' | 'state'> & {
  address: string; workspace?: string; harness?: string; state?: string; own: boolean; owner?: string; host?: string; projects?: string[];
};
/**
 * `aihubs`: the AIHubs asked, when there are several: a row's `scope.cell` says which one it is from. `more`: those that
 * have further agents; `missing`: those whose agents are not in it, and why.
 */
export type AgentListing = { agents: ListedAgent[]; aihubs?: string[]; more?: string[]; missing?: { profile: string; reason: string }[] };

/** The agents a caller may write to, the most recently active first; a step's are its own ticket's, in the order of its address book. */
export async function agentListing(svc: LocalServices, ctx: LocalActorContext, filter: MemberFilter): Promise<AgentListing> {
  const here = localList(svc, ctx, filter).map((member): ListedAgent => ({ ...member, own: true }));
  if (ctx.kind === 'step') return { agents: here };
  const { includeArchived: _all, ...narrowing } = filter, { role, harness, model } = filter;
  const name = filter.name ?? filter.member, project = filter.project ?? ctx.scope?.project;
  const there = role === 'step' || filter.workspace !== undefined || filter.state !== undefined ? []
    : await svc.office?.agentsThere(ctx.actor, { ...(name && { name }), ...(filter.wi && { wi: filter.wi }), ...(project && { project }) },
      filter.cell ?? ctx.profile) ?? [];
  const away = there.flatMap(({ profile, user, agents }) => agents.map((agent): ListedAgent => {
    const wi = agent.address.startsWith('butler:') ? agent.address.slice('butler:'.length) : undefined;
    return { address: `${agent.address}@aihub`, role: wi ? 'butler' : 'session', ...(wi && { member: 'butler' }), ...(agent.name && { title: agent.name }),
      ...(agent.harness && { harness: agent.harness }), ...(agent.model && { model: agent.model }), scope: { cell: profile, ...(wi && { wi }) },
      projects: agent.projects ?? [], own: agent.user_id === user, owner: agent.user_name, host: agent.machine_name, lastActiveAt: agent.last_active_at };
  })).filter(agent => (role ? agent.role === role : agent.role === 'session' || Object.keys(narrowing).length > 0) &&
    (!harness || agent.harness === harness) && (!model || agent.model === model));
  const at = ({ lastActiveAt = '' }: ListedAgent) => lastActiveAt;
  const more = there.filter(part => part.more).map(part => part.profile);
  const missing = there.flatMap(({ profile, missing: reason }) => reason ? [{ profile, reason }] : []);
  return { agents: [...here, ...away].sort((a, b) => at(a) < at(b) ? 1 : at(a) > at(b) ? -1 : 0),
    ...(there.length > 1 && { aihubs: there.map(part => part.profile) }), ...(more.length && { more }), ...(missing.length && { missing }) };
}

export function localShow(svc: LocalServices, ctx: LocalActorContext, input: SendTargetInput): MemberResolution {
  const parsed = parseSendTarget(input);
  if (!parsed.ok) return { kind: 'unavailable', reason: parsed.reason };
  return svc.directory.resolve(ctx.directoryActor, parsed.target.kind === 'to'
    ? { kind: 'address', address: parsed.target.address }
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

/** An agent's address in the directory; a session that is gone keeps its own, for another agent's letters to it go to the owner. */
function reachable(svc: LocalServices, ctx: LocalActorContext, to: string): string {
  const found = svc.directory.resolve(ctx.directoryActor, { kind: 'address', address: to });
  const parsed = parseAddress(to);
  if (found.kind === 'unavailable' && (ctx.kind === 'session' || ctx.kind === 'butler') && parsed?.kind === 'agent' && !parsed.short &&
      svc.mailbox.gone(`session:${parsed.id}`)) return parsed.canonical;
  return resolutionError(found).address;
}

async function resolveTarget(svc: LocalServices, ctx: LocalActorContext, input: LocalSendInput): Promise<string> {
  const parsed = parseSendTarget(input as SendTargetInput);
  if (!parsed.ok) throw new PfError('CORE-400', parsed.message);
  if (parsed.target.kind === 'member') {
    const resolution = svc.directory.resolve(ctx.directoryActor, parsed.target);
    return resolutionError(resolution).address;
  }
  const to = parsed.target.address;
  svc.mailbox.refuseEnded(to);
  if (to === 'owner') throw new PfError('CORE-400', 'Use user:owner@localhost for ordinary human mail.');
  if (to.startsWith('agent:')) return reachable(svc, ctx, to);
  if (to.startsWith('butler:')) return butlerTarget(to, ctx);
  if (to.startsWith('session:')) {
    if (!localAddress(to)) throw new PfError('CORE-400', 'Invalid mailbox address.');
    let canonical: string;
    try { canonical = canonicalAgentAddress(to.slice('session:'.length)); }
    catch { throw new PfError('CORE-400', 'Invalid agent address.'); }
    return reachable(svc, ctx, canonical);
  }
  const addr = parseAddress(to);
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

type Carried = Pick<SendInput, 'ref' | 'options' | 'inputId' | 'scope' | 'workItem' | 'step'>;
/** Sends to an address at AIHub, or answers undefined for one that is not. `carried` goes with it to a reader on this host. */
export async function sendAway(svc: LocalServices, ctx: Pick<LocalActorContext, 'actor' | 'kind' | 'scope' | 'profile'>, to: unknown, text: unknown,
  carried: Carried): Promise<LetterResult | undefined> {
  if (parseAddress(to)?.domain !== 'aihub') return undefined;
  if (!svc.office) throw new PfError('CORE-409', 'This host has no AIHub connection.');
  // A ticket butler belongs to one AIHub: its ticket's.
  const profile = ctx.kind === 'butler' ? ctx.scope?.hub : ctx.profile;
  return svc.office.send(ctx.actor, { ...carried, to: String(to), text: sendText(text), ...(profile && { profile }) });
}

/** Where at AIHub a session finds the member it names, when none of this host fits; undefined leaves the refusal to this host. */
async function memberAway(svc: LocalServices, ctx: LocalActorContext, input: LocalSendInput): Promise<{ profile: string; address: string } | undefined> {
  const parsed = parseSendTarget(input as SendTargetInput);
  // AIHub does not know which workspace a session is in.
  if (ctx.kind !== 'session' || !svc.office || !parsed.ok || parsed.target.kind !== 'member' || parsed.target.workspace !== undefined) return undefined;
  const here = svc.directory.resolve(ctx.directoryActor, parsed.target);
  if (here.kind !== 'unavailable' || here.reason !== 'not-found') return undefined;
  const { member, wi, project } = parsed.target;
  let found;
  try { found = await svc.office.find(ctx.actor, { name: member, ...(wi && { wi }), ...(project && { project }) }, ctx.profile); }
  catch (error) {
    const refused = asPfError(error);
    throw new PfError(refused?.code ?? 'CORE-409', `本机没有「${member}」，AIHub 上也没查成：${refused?.detail ?? errorText(error)}`, undefined, { cause: error });
  }
  if (!found.length) {
    throw new PfError('CORE-404', `本机和 AIHub 上都没有找到「${member}」。对方没公开的会话按名字查不到：可以用 --to user:<用户号>@aihub 写给他本人，或者用 --to 写会话的地址。`);
  }
  if (found.length === 1) return found[0];
  const profiles = [...new Set(found.map(row => row.profile))];
  throw new PfError('CORE-409', `有几个「${member}」，用 --to 写明是哪一个${profiles.length > 1 ? '，并用 --profile 写明 AIHub' : ''}：${
    found.map(row => profiles.length > 1 ? `${row.address}（${row.profile}）` : row.address).join('、')}。`);
}

export async function localSend(svc: LocalServices, ctx: LocalActorContext, input: LocalSendInput): Promise<LetterResult> {
  const ref = typeof input.aboutWi === 'string' && input.aboutWi.trim() !== '' ? { wi: input.aboutWi.trim() } : undefined;
  const carried: Carried = {
    ...(ref && { ref }),
    ...(typeof input.inputId === 'string' && input.inputId !== '' && { inputId: input.inputId }),
    ...(ctx.scope && (ctx.kind === 'step' || ctx.kind === 'butler') && { scope: ctx.scope }),
    ...(ctx.workItem && { workItem: ctx.workItem }), ...(ctx.step && { step: ctx.step }),
  };
  const member = input.member === undefined ? undefined : await memberAway(svc, ctx, input);
  const away = input.member === undefined ? await sendAway(svc, ctx, input.to, input.text, carried)
    : member && await sendAway(svc, { ...ctx, profile: member.profile }, member.address, input.text, carried);
  if (away) return away;
  const to = await resolveTarget(svc, ctx, input);
  const box: LocalMailbox = svc.mailbox.local(ctx.actor);
  return box.send({ ...carried, to, text: sendText(input.text) });
}

export async function localReply(svc: LocalServices, ctx: LocalActorContext, input: { id?: unknown; text?: unknown }): Promise<LetterResult> {
  if (typeof input.id !== 'string' || input.id.trim() === '') throw new PfError('CORE-400', 'Expected message id.');
  const text = sendText(input.text);
  const id = input.id.trim();
  return svc.office ? svc.office.reply(ctx.actor, id, { text, ...(ctx.profile && { profile: ctx.profile }) }) : svc.mailbox.local(ctx.actor).reply(id, { text });
}

export async function localInbox(svc: LocalServices, ctx: LocalActorContext, query: Query): Promise<Message[]> {
  return svc.mailbox.local(ctx.actor).inbox(query);
}

export async function localStatus(svc: LocalServices, ctx: LocalActorContext, id: unknown): Promise<Omit<LocalMessageStatus, 'to'> & { to: string }> {
  if (typeof id !== 'string' || id.trim() === '') throw new PfError('CORE-400', 'Expected message id.');
  return svc.office?.status(ctx.actor, id.trim()) ?? svc.mailbox.local(ctx.actor).status(id.trim());
}

/** Marks the matter a letter is about done, or (`done: false`) takes that back; only the agent that started it. */
export async function localDone(svc: LocalServices, ctx: LocalActorContext, input: { id?: unknown; done?: unknown }): Promise<{ id: string; done: boolean }> {
  if (typeof input.id !== 'string' || input.id.trim() === '') throw new PfError('CORE-400', 'Expected message id.');
  if (ctx.kind === 'user') throw new PfError('AUTH-403', '「办完了」由发起这件事的会话标；人在消息面板的「Agent」里点。');
  const id = input.id.trim(), done = input.done !== false;
  await (svc.office ? svc.office.done(ctx.actor, id, done, ctx.profile) : svc.mailbox.local(ctx.actor).done(id, done));
  return { id, done };
}

export type LocalAction = 'self' | 'list' | 'show' | 'send' | 'reply' | 'inbox' | 'status' | 'done';

export function showSelector(query: { get(name: string): string | null }): SendTargetInput {
  return Object.fromEntries((['to', 'member', 'wi', 'project', 'workspace'] as const).map(key => [key, query.get(key) ?? undefined]));
}

export function inboxQuery(query: { get(name: string): string | null }): Query {
  return {
    ...(query.get('since') && { since: query.get('since')! }),
    ...(query.get('unread') === 'true' && { unread: true }),
  };
}

export async function localAction(svc: LocalServices, ctx: LocalActorContext, action: LocalAction,
  input: { body?: LocalSendInput & { id?: unknown; text?: unknown; done?: unknown }; query?: { get(name: string): string | null } } = {}): Promise<unknown> {
  const query = input.query;
  const body = input.body ?? {};
  switch (action) {
    case 'self': return localSelf(svc, ctx);
    case 'list': return agentListing(svc, ctx, query ? localFilter(query) : {});
    case 'show': return localShow(svc, ctx, query ? showSelector(query) : {});
    case 'send': return localSend(svc, ctx, body);
    case 'reply': return localReply(svc, ctx, body);
    case 'inbox': return localInbox(svc, ctx, query ? inboxQuery(query) : {});
    case 'done': return localDone(svc, ctx, body);
    case 'status': return localStatus(svc, ctx, query?.get('id') ?? undefined);
  }
}
