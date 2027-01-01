import type { EventStore } from '@polyforge/automation/host';
import { agentRoundGroups } from '@polyforge/contract';
import { PfRefusal, type AihubAgents, type api, type LocalAgent } from '@polyforge/contract/host';
import type { DefaultHub } from '@polyforge/hub/host';
import { sessionIDOf } from '@polyforge/messaging';
import { localAction, localFilter, localList, localSelf, localUserContext,
  type AgentRounds, type Drafts, type Liaison, type LocalServices, type Notices, type RoundsWanted } from '@polyforge/messaging/host';
import type { Sessions } from '@polyforge/session/host';
import { cellsOf, scopePairs, type Cell, type WorkspaceScope } from '@polyforge/workspace';
import { HttpError, json, queryKeys, readJson, requestAborted } from '../http.ts';
import { eventsPages } from './events.ts';
import type { PageBindings, PageCall } from './page.ts';

export type AgentSearch = { q?: string; after?: string; limit: number; notMachine: string };
type HubAt = { profile: string; cwd: string; signal: AbortSignal };
export type LocalPagePorts = {
  sessions: Pick<Sessions, 'rows' | 'store'> & Partial<Pick<Sessions, 'retryEventDelivery'>>;
  events?: EventStore;
  rounds: Pick<AgentRounds, 'letters'>;
  liaison: Pick<Liaison, 'list' | 'waitsHere' | 'closed' | 'finished' | 'mark' | 'pass' | 'speaks'>;
  notices: Notices;
  drafts: Pick<Drafts, 'list' | 'start' | 'done'>;
  scope: WorkspaceScope;
  workspaceOf(cwd: string): string | undefined;
  hubs(): ReadonlyMap<string, { machine: string }>;
  defaultHub(): Promise<DefaultHub>;
  ticketSlug(profile: string, wi: string): string | undefined;
  who(at: HubAt): Promise<{ owner?: string }>;
  searchAgents(at: HubAt, search: AgentSearch): Promise<api.AgentsList | PfRefusal>;
};
const agentsLimit = 8;
const maxRounds = 1000;

export function localPages(svc: LocalServices & LocalPagePorts): PageBindings {
  type Run = (ctx: ReturnType<typeof localUserContext>) => Promise<unknown> | unknown;
  async function answer(call: PageCall, run: Run) {
    call.verify();
    const value = await run(localUserContext());
    json(call.res, 200, value as Record<string, unknown>);
  }
  async function host(call: PageCall, run: Run) {
    if (call.principal.kind !== 'user') throw new HttpError(403, '本机功能仅限主机用户。');
    await answer(call, run);
  }
  function profileOf({ url }: PageCall): string | undefined {
    const profile = url.searchParams.get('profile') ?? undefined;
    if (profile === '') throw new HttpError(400, '请写明是哪个 AIHub。');
    return profile;
  }
  async function round(call: PageCall, run: (id: string, profile: string | undefined) => Promise<Record<string, unknown>>, mayOpen: (id: string) => boolean | Promise<boolean> = svc.liaison.waitsHere) {
    queryKeys(call.url.searchParams, ['profile']);
    const profile = profileOf(call);
    if (call.principal.kind !== 'user' && profile === undefined && !await mayOpen(call.params.id!)) throw new HttpError(403, '本机的来往仅限主机用户。');
    call.verify();
    json(call.res, 200, await run(call.params.id!, profile));
  }
  async function aihubAgents(call: PageCall): Promise<AihubAgents> {
    const query = call.url.searchParams;
    queryKeys(query, ['session', 'q', 'after']);
    const session = svc.sessions.store.sessions.get(query.get('session') ?? '');
    if (!session) throw new HttpError(404, '找不到这个会话。');
    const workspace = svc.workspaceOf(session.cwd);
    const cells = workspace === undefined ? [] : cellsOf(await scopePairs(svc.scope, workspace) ?? []);
    const q = query.get('q')?.trim();
    const signal = requestAborted(call.res);
    const [from, cursor] = query.get('after')?.split(/:(.*)/s) ?? [];
    const first = Math.max(0, cells.findIndex(cell => cell.profile === from));
    const missing: string[] = [];
    for (let at = first; at < cells.length; at++) {
      const following = cells[at + 1]?.profile;
      const page = await agentsPage(cells[at]!, signal, { ...(q && { q }), ...(at === first && cursor && { after: cursor }) })
        .catch((error: Error): AihubAgents => {
          if (!following) throw error;
          missing.push(error.message);
          return { agents: [] };
        });
      const next = page.next_cursor ? `${cells[at]!.profile}:${page.next_cursor}` : following && `${following}:`;
      if (page.agents.length || !following) return { ...page, ...(next && { next_cursor: next }), ...(missing.length && { missing }) };
    }
    throw new HttpError(409, '这个会话的工作空间没有绑定 AIHub 项目。');
  }
  const hubName = async (profile: string) =>
    profile === 'default' && (await svc.defaultHub()).identity === 'builtin' ? '内置 AIHub' : ` AIHub「${profile}」`;
  async function agentsPage({ profile, cwd }: Cell, signal: AbortSignal, search: { q?: string; after?: string }): Promise<AihubAgents> {
    const hubs = svc.hubs();
    const machine = hubs.get(profile)?.machine;
    if (!machine) throw new HttpError(503, `还没连上${await hubName(profile)}。`);
    const at = { profile, cwd, signal };
    const [{ owner }, found] = await Promise.all([svc.who(at),
      svc.searchAgents(at, { ...search, limit: agentsLimit, notMachine: machine })]);
    if (found instanceof PfRefusal) throw new HttpError(502, `读不到${await hubName(profile)}：${found.reason()}`);
    return { agents: found.agents ?? [], ...(found.next_cursor && { next_cursor: found.next_cursor }),
      ...(owner && { me: owner }), ...(hubs.size > 1 && { profile }) };
  }
  return {
    'GET /api/local-agents': call => answer(call, async ctx => {
      const rows = new Map(svc.sessions.rows(call.principal).sessions.map(row => [row.id, row]));
      const pairs = await scopePairs(svc.scope, undefined) ?? [];
      const { store } = svc.sessions;
      const agents = localList(svc, ctx, localFilter(call.url.searchParams)).map((agent): LocalAgent => {
        const id = sessionIDOf(agent.address)!;
        const row = rows.get(id);
        const { cell, project, wi } = agent.scope;
        const butler = agent.role === 'butler' ? [...store.sessions.values()].find(({ butler: key }) =>
          key?.cell === cell && key?.wi === wi && key?.generation === agent.generation) : undefined;
        const slug = cell && wi && svc.ticketSlug(cell, wi);
        const lastMessageAt = row?.lastMessageAt ?? (butler && store.lastMessageAt(butler));
        return { ...agent, name: row?.name ?? agent.member!,
          ...((row ?? butler) && { session: (row ?? butler)!.id }), ...(slug && { workItem: slug }),
          projects: wi && project ? [project] : [...new Set(pairs.filter(pair => pair.workspace === agent.workspace).map(pair => pair.project))],
          ...(lastMessageAt !== undefined && { lastMessageAt }) };
      });
      return { self: localSelf(svc, ctx), agents };
    }),
    'GET /api/aihub-agents': call => answer(call, () => aihubAgents(call)),
    'GET /api/local-agents/show': call => host(call, ctx => localAction(svc, ctx, 'show', { query: call.url.searchParams })),
    'GET /api/agent-rounds': async call => {
      const query = call.url.searchParams;
      queryKeys(query, [...agentRoundGroups, 'profile']);
      const wanted = Object.fromEntries(agentRoundGroups.map(group => [group, Number(query.get(group) ?? 0)])) as RoundsWanted;
      if (Object.values(wanted).some(count => !Number.isInteger(count) || count < 0 || count > maxRounds)) throw new HttpError(400, '要读的条数无效。');
      call.verify();
      json(call.res, 200, await svc.liaison.list(wanted, call.principal.kind === 'user', profileOf(call)));
    },
    'GET /api/agent-rounds/{id}': call => round(call, async (id, profile) => ({ letters: await svc.rounds.letters(id, profile) }), id => svc.liaison.closed(id) || svc.liaison.waitsHere(id)),
    'POST /api/agent-rounds/{id}/done': async call => {
      const { done, lastId } = await readJson(call.req, 1024);
      if (typeof done !== 'boolean' || (lastId !== undefined && typeof lastId !== 'string')) throw new HttpError(400, '请写明办完了没有。');
      return round(call, async (id, profile) => { await svc.liaison.mark(id, done, profile, lastId); return { ok: true }; },
        id => (!done && (svc.liaison.finished(id) || svc.liaison.closed(id))) || svc.liaison.waitsHere(id));
    },
    'POST /api/agent-rounds/{id}/pass': async call => {
      const { session, note, lastId } = await readJson(call.req);
      if (typeof session !== 'string' || (note !== undefined && typeof note !== 'string') || (lastId !== undefined && typeof lastId !== 'string')) throw new HttpError(400, '请写明转给哪个会话。');
      return round(call, (id, profile) => svc.liaison.pass({ id, to: session, note, profile, lastId }));
    },
    'GET /api/notices': call => answer(call, () => ({ notices: svc.notices.list(call.principal.kind === 'user') })),
    'POST /api/notices/{id}/read': call => answer(call, async () => { await svc.notices.read(call.params.id!); return { ok: true }; }),
    'GET /api/message-drafts': call => host(call, () => ({ drafts: svc.drafts.list() })),
    'POST /api/message-drafts': call => host(call, async () => ({ draft: svc.drafts.start(await readJson(call.req)) })),
    'POST /api/message-drafts/{id}/done': call => host(call, async () => ({ draft: await svc.drafts.done(call.params.id) })),
    ...(svc.events && svc.sessions.retryEventDelivery
      ? eventsPages({ events: svc.events, retry: (eventId, listenerId) => svc.sessions.retryEventDelivery!(eventId, listenerId) })
      : {}),
  };
}
