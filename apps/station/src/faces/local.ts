import { HttpError, json, readJson } from '../http.ts';
import {
  localFilter, localInbox, localList, localReply, localSelf, localSend, localShow, localStatus,
  localUserContext, type LocalServices,
} from '../local.ts';
import type { PageBindings, PageCall } from './page.ts';

/** Local directory and mailbox pages for a signed-in host user; devices and other principals never reach them. */
export function localPages(svc: LocalServices): PageBindings {
  async function host(call: PageCall, run: (ctx: ReturnType<typeof localUserContext>) => Promise<unknown> | unknown) {
    if (call.principal.kind !== 'user') throw new HttpError(403, '本机功能仅限主机用户。');
    call.verify();
    const value = await run(localUserContext());
    json(call.res, 200, value as Record<string, unknown>);
  }
  return {
    'GET /api/local-agents': call => host(call, ctx => ({
      self: localSelf(svc, ctx), agents: localList(svc, ctx, localFilter(call.url.searchParams)),
    })),
    'GET /api/local-agents/show': call => host(call, ctx => localShow(svc, ctx, {
      ...(call.url.searchParams.get('to') !== null && { to: call.url.searchParams.get('to')! }),
      ...(call.url.searchParams.get('member') !== null && { member: call.url.searchParams.get('member')! }),
      ...(call.url.searchParams.get('channel') !== null && { channel: call.url.searchParams.get('channel')! }),
    })),
    'GET /api/local-messages': call => host(call, async ctx => ({
      messages: await localInbox(svc, ctx, {
        ...(call.url.searchParams.get('since') && { since: call.url.searchParams.get('since')! }),
        ...(call.url.searchParams.get('unread') === 'true' && { unread: true }),
      }),
    })),
    'POST /api/local-messages': call => host(call, async ctx => {
      const body = await readJson(call.req, 32 * 1024);
      return localSend(svc, ctx, body);
    }),
    'POST /api/local-messages/reply': call => host(call, async ctx => {
      const body = await readJson(call.req, 32 * 1024);
      return localReply(svc, ctx, body);
    }),
    'GET /api/local-messages/status': call => host(call, ctx => localStatus(svc, ctx, call.url.searchParams.get('id') ?? undefined)),
  };
}
