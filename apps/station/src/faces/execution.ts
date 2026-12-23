import { laneOps, ownerInbox, OwnerLocalAddress, type Operation } from '@polyforge/contract';
import { ensureLaneSession, laneSessionPort, listLaneSessions, ownerReply } from '@polyforge/execution';
import { LaneError, workflow } from '@polyforge/workflow';
import { pageKey } from './http.ts';
import { HttpError, json, readJson, refused, writeError, type Data } from '../http.ts';
import { owner, type StationServices } from '../services.ts';
import { LaneRequestError, laneAnswer, laneErrorCode, laneErrorStatus, parseLaneBody, parseLaneQuery } from './lane-requests.ts';
import type { PageBindings, PageCall } from './page.ts';

export function executionPages(services: StationServices, factory: string, registered: (workspace: string) => boolean,
  options: { ensure?: (workspace: string) => Promise<unknown> } = {}): PageBindings {
  // The one run the read names, or the guard's own not-open refusal as the page's 404.
  function runOf(hub: ReturnType<StationServices['hub']>, wi: string) {
    try { return hub.guard.get(wi); } catch { throw new HttpError(404, `Run not open: ${wi}`); }
  }
  function scope({ url }: PageCall) {
    const hub = services.hub(url.searchParams.get('hub') ?? '');
    const project = url.searchParams.get('project') ?? '';
    if (!hub.projects.rows.has(project)) throw new HttpError(404, 'Unknown project');
    return { hub, project };
  }
  const pages: PageBindings = {
    'GET /api/polyforge/runs/{wi}': call => {
      const { hub, project } = scope(call);
      // A work item this host holds no run of answers with the guard's own sentence: the page's
      // merged step view words that absence itself, so it must reach the page instead of the
      // host's generic failure.
      const run = runOf(hub, call.params.wi);
      if (run.lane.project !== project) throw new HttpError(404, 'Unknown run');
      json(call.res, 200, { run, ledger: hub.guard.ledger(run.wi) });
    },
  };
  function bind(row: Operation, run: (call: PageCall, body: Data) => Promise<unknown>) {
    pages[pageKey(row)] = async call => {
      const read = row.method === 'GET' || row.method === 'HEAD';
      try {
        const emptyDelete = row.method === 'DELETE' && call.req.headers['content-type'] === undefined
          && !Number(call.req.headers['content-length'] ?? 0);
        const body = read || emptyDelete ? {} : await readJson(call.req, 8 << 20);
        call.verify();
        if (!read && call.req.headers.origin !== call.origin.origin) throw refused(403, '需要主机页面发起的请求（Origin）。');
        const answer = await run(call, body);
        call.verify();
        json(call.res, 200, (answer ?? { ok: true }) as Data);
      } catch (error) {
        throw read ? error : writeError(error);
      }
    };
  }
  const all = () => [...services.hubs.values()].flatMap(h => [...h.projects.rows.values()]);
  bind(ownerInbox.list, async ({ url }) => {
    const q = url.searchParams;
    if (q.get('for') !== 'owner') throw new HttpError(400, 'Expected owner inbox');
    const [first] = all();
    if (!first) return [];
    const { profile: hub, project } = first.pair;
    const messages = await services.mailbox.for(owner, { hub, project }).inbox('owner', {
      since: q.get('since') ?? undefined, unread: q.get('unread') === 'true' });
    return messages.filter(m => m.hub !== undefined && m.project !== undefined && services.hubs.get(m.hub)?.projects.rows.has(m.project));
  });
  bind(ownerInbox.ack, async ({ principal }, { id, reply: text }) => {
    if (typeof id !== 'string' || (text !== undefined && typeof text !== 'string')) throw new HttpError(400, 'Expected id and optional reply');
    for (const { pair } of all()) {
      const scope = { hub: pair.profile, project: pair.project };
      const found = await services.mailbox.message(scope, id);
      if (!found || found.to === OwnerLocalAddress) continue;
      // A question on a run whose claim is released or that the owner paused: the answer has to open that first.
      const wi = found.to === 'owner' && !found.read && text !== undefined ? found.ref?.wi : undefined;
      const connection = services.hubs.get(pair.profile);
      const run = wi && connection?.guard.list().find(row => row.wi === wi);
      return run && connection?.parkOf?.(run) ? connection.answerWaiting!(run.wi, text!) : ownerReply(services, scope, id, text);
    }
    // A run that waits for its owner without a question is answered by its work item id.
    if (text !== undefined) for (const connection of services.hubs.values()) {
      const answered = await connection.answerWaiting?.(id, text);
      if (answered) return answered;
    }
    else if (principal.kind === 'user') return services.mailbox.local({ kind: 'user' }).read(id);
    throw new HttpError(404, 'Message not found');
  });
  function name(value: unknown) {
    if (typeof value !== 'string' || !value) throw new HttpError(400, 'Expected lane name');
    return value;
  }
  const allRows = () => all();
  for (const row of Object.values(laneOps)) bind(row, async (call, body) => {
    const q = call.url.searchParams;
    let laneQuery: ReturnType<typeof parseLaneQuery>;
    try { laneQuery = parseLaneQuery(q); } catch (error) {
      if (error instanceof LaneRequestError) throw new HttpError(400, error.message);
      throw error;
    }
    const { workspace, project, profile: requestedProfile } = laneQuery;
    if (!registered(workspace)) throw new HttpError(403, 'Workspace or project out of scope');
    let match: ReturnType<typeof all>[number] | undefined;
    if (project !== '') {
      match = allRows().find(({ pair }) => pair.workspace === workspace && pair.project === project
        && (requestedProfile === undefined || pair.profile === requestedProfile));
      if (!match) throw new HttpError(403, 'Workspace or project out of scope');
    }
    try {
      await options.ensure?.(workspace);
      const source = match?.source ?? workflow({ factory, workspace, version: 1, sessions: laneSessionPort(services.sessions, workspace) });
      const { lanes } = source;
      const payload = () => {
        try { return parseLaneBody(row, body); } catch (error) {
          if (error instanceof LaneRequestError) throw new HttpError(400, error.message);
          throw error;
        }
      };
      return await laneAnswer(row, {
        lanes, payload, name, copyId: call.params.id, query: q,
        hooks: {
          ensureSession: session => ensureLaneSession(services.sessions, { workspace, ...session }),
          workflowSessions: sessionsQuery => {
            const workflowId = sessionsQuery.get('id');
            return listLaneSessions(services.sessions, { workspace, ...(workflowId ? { id: workflowId } : {}) });
          },
        },
      });
    } catch (error) {
      if (error instanceof LaneRequestError) throw new HttpError(400, error.message);
      if (error instanceof LaneError) {
        const status = laneErrorStatus(error.code);
        throw new HttpError(status, error.message, { code: laneErrorCode(error.code),
          ...(row.method !== 'GET' ? { ok: false, outcome: 'refused' } : {}) });
      }
      throw error;
    }
  });
  return pages;
}
