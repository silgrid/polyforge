import { PfRefusal, type AihubAgents, type api, type LocalAgent } from '@polyforge/contract/host';
import { sessionIDOf } from '@polyforge/messaging';
import type { Drafts } from '@polyforge/messaging/station';
import type { Sessions } from '@polyforge/session/service';
import { cellsOf, scopePairs, type WorkspaceScope } from '@polyforge/workspace';
import { HttpError, json, queryKeys, readJson, requestAborted } from '../http.ts';
import { localAction, localFilter, localList, localSelf, localUserContext, type LocalServices } from '../local.ts';
import type { PageBindings, PageCall } from './page.ts';

/** One page of an AIHub's agent directory, most recently active first, without the agents of the machine `notMachine`. */
export type AgentSearch = { q?: string; after?: string; limit: number; notMachine: string };
type HubAt = { profile: string; cwd: string; signal: AbortSignal };
export type LocalPagePorts = {
  sessions: Pick<Sessions, 'rows' | 'store'>;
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
/** What the page shows at once, and adds with each 「…」. */
const agentsPage = 8;

/** Local directory and mailbox pages for a signed-in host user; devices and other principals never reach them. */
export function localPages(svc: LocalServices & LocalPagePorts): PageBindings {
  async function host(call: PageCall, run: (ctx: ReturnType<typeof localUserContext>) => Promise<unknown> | unknown) {
    if (call.principal.kind !== 'user') throw new HttpError(403, '本机功能仅限主机用户。');
    call.verify();
    const value = await run(localUserContext());
    json(call.res, 200, value as Record<string, unknown>);
  }
  const read = (call: PageCall) => readJson(call.req, 32 * 1024);
  const action = (call: PageCall, name: Parameters<typeof localAction>[2]) =>
    host(call, ctx => localAction(svc, ctx, name, { query: call.url.searchParams }));
  /** The other hosts' agents, from the AIHub the asking session's workspace is bound to. */
  async function aihubAgents(call: PageCall): Promise<AihubAgents> {
    const query = call.url.searchParams;
    queryKeys(query, ['session', 'q', 'after']);
    const session = svc.sessions.store.sessions.get(query.get('session') ?? '');
    if (!session) throw new HttpError(404, '找不到这个会话。');
    const workspace = svc.workspaceOf(session.cwd);
    const [cell] = workspace === undefined ? [] : cellsOf(await scopePairs(svc.scope, workspace) ?? []);
    if (!cell) throw new HttpError(409, '这个会话的工作空间没有绑定 AIHub 项目。');
    const { profile, cwd } = cell;
    const hubs = svc.hubs();
    const machine = hubs.get(profile)?.machine;
    if (!machine) throw new HttpError(503, `还没连上 AIHub「${profile}」。`);
    const q = query.get('q')?.trim();
    const after = query.get('after');
    const at = { profile, cwd, signal: requestAborted(call.res) };
    const [{ owner }, found] = await Promise.all([svc.who(at),
      svc.searchAgents(at, { ...(q && { q }), ...(after && { after }), limit: agentsPage, notMachine: machine })]);
    if (found instanceof PfRefusal) {
      // An AIHub without the directory has no such route.
      throw found.code === 'HTTP-404' ? new HttpError(409, 'AIHub 版本太旧，升级后才能选其他主机的会话。')
        : new HttpError(502, `读不到 AIHub「${profile}」：${found.reason()}`);
    }
    return { agents: found.agents ?? [], ...(found.next_cursor && { next_cursor: found.next_cursor }),
      ...(owner && { me: owner }), ...(hubs.size > 1 && { profile }) };
  }
  return {
    'GET /api/local-agents': call => host(call, async ctx => {
      const rows = new Map(svc.sessions.rows(call.principal).sessions.map(row => [row.id, row]));
      const pairs = await scopePairs(svc.scope, undefined) ?? [];
      const { store } = svc.sessions;
      const mailed = svc.mailbox.mailed();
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
        return { ...agent, name: row?.name ?? agent.member!, mailed: mailed.has(`session:${id}`),
          ...((row ?? butler) && { session: (row ?? butler)!.id }), ...(slug && { workItem: slug }),
          projects: wi && project ? [project] : [...new Set(pairs.filter(pair => pair.workspace === agent.workspace).map(pair => pair.project))],
          ...(lastMessageAt !== undefined && { lastMessageAt }) };
      });
      return { self: localSelf(svc, ctx), agents };
    }),
    'GET /api/aihub-agents': call => host(call, () => aihubAgents(call)),
    'GET /api/local-agents/show': call => action(call, 'show'),
    'GET /api/local-messages': call => host(call, async ctx => ({ messages: await localAction(svc, ctx, 'inbox', { query: call.url.searchParams }) })),
    'POST /api/local-messages': call => host(call, async ctx => localAction(svc, ctx, 'send', { query: call.url.searchParams, body: await read(call) })),
    'POST /api/local-messages/reply': call => host(call, async ctx => localAction(svc, ctx, 'reply', { query: call.url.searchParams, body: await read(call) })),
    'GET /api/local-messages/status': call => action(call, 'status'),
    'GET /api/message-drafts': call => host(call, () => ({ drafts: svc.drafts.list() })),
    'POST /api/message-drafts': call => host(call, async () => ({ draft: svc.drafts.start(await readJson(call.req)) })),
    'POST /api/message-drafts/{id}/done': call => host(call, async () => ({ draft: await svc.drafts.done(call.params.id) })),
  };
}
