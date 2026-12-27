import { agentRoundGroups } from '@polyforge/contract';
import { PfRefusal, type AihubAgents, type api, type LocalAgent } from '@polyforge/contract/host';
import { sessionIDOf } from '@polyforge/messaging';
import type { AgentRounds, Drafts, RoundsWanted } from '@polyforge/messaging/station';
import type { Sessions } from '@polyforge/session/service';
import { cellsOf, scopePairs, type Cell, type WorkspaceScope } from '@polyforge/workspace';
import { HttpError, json, queryKeys, readJson, requestAborted } from '../http.ts';
import { localAction, localFilter, localList, localSelf, localUserContext, type LocalServices } from '../local.ts';
import type { PageBindings, PageCall } from './page.ts';

/** One page of an AIHub's agent directory, most recently active first, without the agents of the machine `notMachine`. */
export type AgentSearch = { q?: string; after?: string; limit: number; notMachine: string };
type HubAt = { profile: string; cwd: string; signal: AbortSignal };
export type LocalPagePorts = {
  sessions: Pick<Sessions, 'rows' | 'store'>;
  rounds: AgentRounds;
  drafts: Pick<Drafts, 'list' | 'start' | 'done'>;
  scope: WorkspaceScope;
  workspaceOf(cwd: string): string | undefined;
  /** The connected AIHubs and this host's machine on each. */
  hubs(): ReadonlyMap<string, { machine: string }>;
  /** A ticket this host works on, as `<project>#<seq>`. */
  ticketSlug(profile: string, wi: string): string | undefined;
  /** The AIHub user this host acts for. */
  who(at: HubAt): Promise<{ owner?: string }>;
  searchAgents(at: HubAt, search: AgentSearch): Promise<api.AgentsList | PfRefusal>;
};
/** How many of the AIHub's agents one answer has. */
const agentsLimit = 8;
/** The most rounds of one group a page asks for. */
const maxRounds = 1000;

/**
 * Local directory pages for a signed-in host user. Of these a device reads the two session lists, as that user does, and
 * the rounds over AIHub, as it does the team's messages, but no round of this host's own. No other principal reaches them.
 */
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
  async function round(call: PageCall, run: (id: string, profile: string | undefined) => Promise<Record<string, unknown>>) {
    queryKeys(call.url.searchParams, ['profile']);
    const profile = call.url.searchParams.get('profile') ?? undefined;
    if (call.principal.kind !== 'user' && profile === undefined) throw new HttpError(403, '本机的来往仅限主机用户。');
    call.verify();
    json(call.res, 200, await run(call.params.id!, profile));
  }
  /**
   * The other hosts' agents, from the AIHubs the asking session's workspace is bound to, one after the other. A page comes
   * from one AIHub, and its cursor is `<AIHub>:<that AIHub's own cursor>`.
   */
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
    for (let at = first; at < cells.length; at++) {
      const page = await agentsPage(cells[at]!, signal, { ...(q && { q }), ...(at === first && cursor && { after: cursor }) });
      const following = cells[at + 1]?.profile;
      const next = page.next_cursor ? `${cells[at]!.profile}:${page.next_cursor}` : following && `${following}:`;
      if (page.agents.length || !following) return { ...page, ...(next && { next_cursor: next }) };
    }
    throw new HttpError(409, '这个会话的工作空间没有绑定 AIHub 项目。');
  }
  async function agentsPage({ profile, cwd }: Cell, signal: AbortSignal, search: { q?: string; after?: string }): Promise<AihubAgents> {
    const hubs = svc.hubs();
    const machine = hubs.get(profile)?.machine;
    if (!machine) throw new HttpError(503, `还没连上 AIHub「${profile}」。`);
    const at = { profile, cwd, signal };
    const [{ owner }, found] = await Promise.all([svc.who(at),
      svc.searchAgents(at, { ...search, limit: agentsLimit, notMachine: machine })]);
    if (found instanceof PfRefusal) {
      // An AIHub without the directory has no such route.
      throw found.code === 'HTTP-404' ? new HttpError(409, 'AIHub 版本太旧，升级后才能选其他主机的会话。')
        : new HttpError(502, `读不到 AIHub「${profile}」：${found.reason()}`);
    }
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
        // A butler keeps its address while its sessions change.
        const butler = agent.role === 'butler' ? [...store.sessions.values()].find(({ butler: key }) =>
          key?.cell === cell && key?.wi === wi && key?.generation === agent.generation) : undefined;
        const slug = cell && wi && svc.ticketSlug(cell, wi);
        const lastMessageAt = row?.lastMessageAt ?? (butler && store.lastMessageAt(butler));
        // A step or a ticket butler has no row in the session list; it goes by its member name.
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
      queryKeys(query, agentRoundGroups);
      const wanted = Object.fromEntries(agentRoundGroups.map(group => [group, Number(query.get(group) ?? 0)])) as RoundsWanted;
      if (Object.values(wanted).some(count => !Number.isInteger(count) || count < 0 || count > maxRounds)) throw new HttpError(400, '要读的条数无效。');
      call.verify();
      json(call.res, 200, await svc.rounds.list(wanted, call.principal.kind === 'user'));
    },
    'GET /api/agent-rounds/{id}': call => round(call, async (id, profile) => ({ letters: await svc.rounds.letters(id, profile) })),
    'POST /api/agent-rounds/{id}/done': async call => {
      const { done } = await readJson(call.req, 1024);
      if (typeof done !== 'boolean') throw new HttpError(400, '请写明办完了没有。');
      return round(call, async (id, profile) => { await svc.rounds.done(id, done, profile); return { ok: true }; });
    },
    'GET /api/message-drafts': call => host(call, () => ({ drafts: svc.drafts.list() })),
    'POST /api/message-drafts': call => host(call, async () => ({ draft: svc.drafts.start(await readJson(call.req)) })),
    'POST /api/message-drafts/{id}/done': call => host(call, async () => ({ draft: await svc.drafts.done(call.params.id) })),
  };
}
