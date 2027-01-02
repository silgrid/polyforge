import { PfRefusal, type AihubAgents, type api, type LocalAgent } from '@polyforge/contract/host';
import type { DefaultHub } from '@polyforge/hub/host';
import { failure, PfError } from '@polyforge/kernel';
import { sessionIDOf } from '@polyforge/messaging';
import type { localList, localSelf } from '@polyforge/messaging/host';
import type { Sessions } from '@polyforge/session/host';
import { cellsOf, scopePairs, type Cell, type WorkspaceScope } from '@polyforge/workspace';

export type AgentSearch = { q?: string; after?: string; limit: number; notMachine: string };
type HubAt = { profile: string; cwd: string; signal: AbortSignal };
export type LocalAgentPorts = {
  sessions: Pick<Sessions, 'rows' | 'store'>;
  scope: WorkspaceScope;
  workspaceOf(cwd: string): string | undefined;
  hubs(): ReadonlyMap<string, { machine: string }>;
  defaultHub(): Promise<DefaultHub>;
  ticketSlug(profile: string, wi: string): string | undefined;
  who(at: HubAt): Promise<{ owner?: string }>;
  searchAgents(at: HubAt, search: AgentSearch): Promise<api.AgentsList | PfRefusal>;
};

const agentsLimit = 8;

const hubName = async (svc: Pick<LocalAgentPorts, 'defaultHub'>, profile: string) =>
  profile === 'default' && (await svc.defaultHub()).identity === 'builtin' ? '内置 AIHub' : ` AIHub「${profile}」`;

async function agentsPage(
  svc: LocalAgentPorts,
  { profile, cwd }: Cell,
  signal: AbortSignal,
  search: { q?: string; after?: string },
): Promise<AihubAgents> {
  const hubs = svc.hubs();
  const machine = hubs.get(profile)?.machine;
  if (!machine) throw failure(503, `还没连上${await hubName(svc, profile)}。`);
  const at = { profile, cwd, signal };
  const [{ owner }, found] = await Promise.all([svc.who(at),
    svc.searchAgents(at, { ...search, limit: agentsLimit, notMachine: machine })]);
  if (found instanceof PfRefusal) throw failure(502, `读不到${await hubName(svc, profile)}：${found.reason()}`);
  return { agents: found.agents ?? [], ...(found.next_cursor && { next_cursor: found.next_cursor }),
    ...(owner && { me: owner }), ...(hubs.size > 1 && { profile }) };
}

export async function aihubAgents(
  svc: LocalAgentPorts,
  sessionId: string,
  rawQ: string | undefined,
  after: string | undefined,
  signal: AbortSignal,
): Promise<AihubAgents> {
  const session = svc.sessions.store.sessions.get(sessionId);
  if (!session) throw failure(404, '找不到这个会话。');
  const workspace = svc.workspaceOf(session.cwd);
  const cells = workspace === undefined ? [] : cellsOf(await scopePairs(svc.scope, workspace) ?? []);
  const q = rawQ?.trim();
  const [from, cursor] = after?.split(/:(.*)/s) ?? [];
  const first = Math.max(0, cells.findIndex(cell => cell.profile === from));
  const missing: string[] = [];
  for (let at = first; at < cells.length; at++) {
    const following = cells[at + 1]?.profile;
    const page = await agentsPage(svc, cells[at]!, signal, { ...(q && { q }), ...(at === first && cursor && { after: cursor }) })
      .catch((error: Error): AihubAgents => {
        if (!following) throw error;
        missing.push(error instanceof PfError ? error.detail : error.message);
        return { agents: [] };
      });
    const next = page.next_cursor ? `${cells[at]!.profile}:${page.next_cursor}` : following && `${following}:`;
    if (page.agents.length || !following) return { ...page, ...(next && { next_cursor: next }), ...(missing.length && { missing }) };
  }
  throw failure(409, '这个会话的工作空间没有绑定 AIHub 项目。');
}

export async function joinLocalAgents(
  svc: Pick<LocalAgentPorts, 'sessions' | 'scope' | 'ticketSlug'>,
  list: ReturnType<typeof localList>,
  self: ReturnType<typeof localSelf>,
  sessionRows: ReturnType<Sessions['rows']>['sessions'],
): Promise<{ self: ReturnType<typeof localSelf>; agents: LocalAgent[] }> {
  const rows = new Map(sessionRows.map(row => [row.id, row]));
  const pairs = await scopePairs(svc.scope, undefined) ?? [];
  const { store } = svc.sessions;
  const agents = list.map((agent): LocalAgent => {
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
  return { self, agents };
}
