import type { EventStore } from '@polyforge/automation/host';
import { agentRoundGroups } from '@polyforge/contract';
import type { AihubAgents } from '@polyforge/contract/host';
import { aihubAgents as listAihubAgents, joinLocalAgents, type AgentSearch, type LocalAgentPorts } from '@polyforge/execution';
import { PfError } from '@polyforge/kernel';
import { localAction, localFilter, localList, localSelf, localUserContext,
  type AgentRounds, type Drafts, type Liaison, type LocalServices, type Notices, type RoundsWanted } from '@polyforge/messaging/host';
import type { Sessions } from '@polyforge/session/host';
import { HttpError, json, queryKeys, readJson, requestAborted } from '../http.ts';
import { eventsPages } from './events.ts';
import { httpErrorOf } from './http.ts';
import type { PageBindings, PageCall } from './page.ts';

export type { AgentSearch };
export type LocalPagePorts = LocalAgentPorts & {
  sessions: Pick<Sessions, 'rows' | 'store'> & Partial<Pick<Sessions, 'retryEventDelivery'>>;
  events?: EventStore;
  rounds: Pick<AgentRounds, 'letters'>;
  liaison: Pick<Liaison, 'list' | 'waitsHere' | 'closed' | 'finished' | 'mark' | 'pass' | 'speaks'>;
  notices: Notices;
  drafts: Pick<Drafts, 'list' | 'start' | 'done'>;
};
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
    try {
      return await listAihubAgents(
        svc, query.get('session') ?? '', query.get('q') ?? undefined, query.get('after') ?? undefined, requestAborted(call.res),
      );
    } catch (error) {
      throw error instanceof PfError ? httpErrorOf(error) : error;
    }
  }
  return {
    'GET /api/local-agents': call => answer(call, ctx => {
      const rows = svc.sessions.rows(call.principal).sessions;
      const agents = localList(svc, ctx, localFilter(call.url.searchParams));
      return joinLocalAgents(svc, agents, localSelf(svc, ctx), rows);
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
