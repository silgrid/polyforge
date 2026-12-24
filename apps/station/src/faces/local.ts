import { sessionIDOf } from '@polyforge/messaging';
import type { Sessions } from '@polyforge/session/service';
import { HttpError, json, readJson } from '../http.ts';
import { localAction, localFilter, localList, localSelf, localUserContext, type LocalServices } from '../local.ts';
import type { PageBindings, PageCall } from './page.ts';

/** Local directory and mailbox pages for a signed-in host user; devices and other principals never reach them. */
export function localPages(svc: LocalServices & { sessions: Pick<Sessions, 'rows'> }): PageBindings {
  async function host(call: PageCall, run: (ctx: ReturnType<typeof localUserContext>) => Promise<unknown> | unknown) {
    if (call.principal.kind !== 'user') throw new HttpError(403, '本机功能仅限主机用户。');
    call.verify();
    const value = await run(localUserContext());
    json(call.res, 200, value as Record<string, unknown>);
  }
  const read = (call: PageCall) => readJson(call.req, 32 * 1024);
  const action = (call: PageCall, name: Parameters<typeof localAction>[2]) =>
    host(call, ctx => localAction(svc, ctx, name, { query: call.url.searchParams }));
  return {
    'GET /api/local-agents': call => host(call, async ctx => {
      const names = new Map(svc.sessions.rows(call.principal).sessions.map(row => [row.id, row.name]));
      const mailed = svc.mailbox.mailed();
      const agents = localList(svc, ctx, localFilter(call.url.searchParams)).map(agent => {
        const id = sessionIDOf(agent.address)!;
        // A step or a ticket butler has no row in the session list; it goes by its member name.
        return { ...agent, name: names.get(id) ?? agent.member!, mailed: mailed.has(`session:${id}`) };
      });
      return { self: localSelf(svc, ctx), agents };
    }),
    'GET /api/local-agents/show': call => action(call, 'show'),
    'GET /api/local-messages': call => host(call, async ctx => ({ messages: await localAction(svc, ctx, 'inbox', { query: call.url.searchParams }) })),
    'POST /api/local-messages': call => host(call, async ctx => localAction(svc, ctx, 'send', { query: call.url.searchParams, body: await read(call) })),
    'POST /api/local-messages/reply': call => host(call, async ctx => localAction(svc, ctx, 'reply', { query: call.url.searchParams, body: await read(call) })),
    'GET /api/local-messages/status': call => action(call, 'status'),
  };
}
