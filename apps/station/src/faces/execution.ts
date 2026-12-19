import { laneOps, ownerInbox, type LaneChatInput, type LaneDraftOpen, type LaneDraftUpdate, type LaneFiles, type Operation } from '@polyforge/contract';
import { ownerReply } from '@polyforge/execution';
import { LaneError, workflow } from '@polyforge/workflow';
import { pageKey } from './http.ts';
import { HttpError, json, readJson, refused, requestAborted, writeError, type Data } from '../http.ts';
import { owner, type StationServices } from '../services.ts';
import { LaneRequestError, catalogQuery, laneErrorCode, laneErrorStatus, parseLaneBody, parseLaneQuery } from './lane-requests.ts';
import type { PageBindings, PageCall } from './page.ts';

type DraftService = ReturnType<typeof import('@polyforge/workflow').createDraftService>;

export function executionPages(services: StationServices, factory: string, registered: (workspace: string) => boolean,
  options: { drafts?: DraftService; ensure?: (workspace: string) => Promise<unknown> } = {}): PageBindings {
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
    'GET /api/polyforge/runs': call => {
      const { hub, project } = scope(call);
      json(call.res, 200, { runs: hub.guard.list().filter(run => run.lane.project === project) });
    },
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
  bind(ownerInbox.ack, async (_, { id, reply: text }) => {
    if (typeof id !== 'string' || (text !== undefined && typeof text !== 'string')) throw new HttpError(400, 'Expected id and optional reply');
    for (const { pair } of all()) {
      const scope = { hub: pair.profile, project: pair.project };
      if (await services.mailbox.message(scope, id)) return ownerReply(services, scope, id, text);
    }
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
      const source = match?.source ?? workflow({ factory, workspace, version: 1 });
      const { lanes } = source;
      const scope = { workspace, project, profile: requestedProfile ?? match?.pair.profile ?? '' };
      const draftService = () => {
        if (!options.drafts) throw new LaneError('lane-unavailable', '草稿服务不可用（未配置状态目录）');
        return options.drafts;
      };
      const payload = () => {
        try { return parseLaneBody(row, body, q); } catch (error) {
          if (error instanceof LaneRequestError) throw new HttpError(400, error.message);
          throw error;
        }
      };
      switch (row) {
        case laneOps.list: return { lanes: await lanes.list() };
        case laneOps.read: return await lanes.read(name(q.get('name')));
        case laneOps.seeds: return { seeds: await lanes.seeds() };
        case laneOps.catalog: {
          const detail = catalogQuery(q);
          if (!detail) return { lanes: await lanes.catalog() };
          const catalog = lanes as typeof lanes & { catalogRead(name: string, version: number): Promise<unknown> };
          return { detail: await catalog.catalogRead(detail.name, detail.version) };
        }
        case laneOps.write: {
          const p = payload();
          await lanes.write(name(p.name), p.files as LaneFiles, p.ifHash !== undefined ? { ifHash: name(p.ifHash) } : {});
          return { ok: true };
        }
        case laneOps.remove: {
          const p = payload();
          await lanes.remove(name(p.name), { ifHash: name(p.ifHash) });
          return { ok: true };
        }
        case laneOps.publish: return await lanes.publish(name(payload().name));
        case laneOps.install: {
          const p = payload();
          return await lanes.install(name(p.name), p.version as number);
        }
        case laneOps.installBuiltin: {
          const p = payload();
          return await lanes.installBuiltin(name(p.name), {
            seedHash: name(p.seedHash), expect: p.expect as 'installed' | 'absent',
            ...(p.ifHash !== undefined ? { ifHash: name(p.ifHash) } : {}),
          });
        }
        case laneOps.drafts: return { drafts: await draftService().list(scope) };
        case laneOps.openDraft: return await draftService().open(scope, payload() as unknown as LaneDraftOpen);
        case laneOps.readDraft: return await draftService().read(scope, call.params.id);
        case laneOps.writeDraft:
          return await draftService().update(scope, call.params.id, payload() as unknown as LaneDraftUpdate & { ifRevision: number });
        case laneOps.deleteDraft:
          await draftService().discard(scope, call.params.id, payload() as { ifRevision?: number });
          return { ok: true };
        case laneOps.saveDraft:
          return await draftService().save(scope, call.params.id, payload() as { ifRevision: number });
        case laneOps.applyProposal:
          return await draftService().apply(scope, call.params.id, payload() as { ifRevision: number; proposalId: string });
        case laneOps.chatDraft:
          return await draftService().chat(scope, call.params.id, payload() as unknown as LaneChatInput, requestAborted(call.res));
      }
    } catch (error) {
      if (error instanceof LaneRequestError) throw new HttpError(400, error.message);
      if (error instanceof LaneError) {
        const status = laneErrorStatus(error.code, row === laneOps.install ? 502 : 503);
        throw new HttpError(status, error.message, { code: laneErrorCode(error.code),
          ...(row.method !== 'GET' ? { ok: false, outcome: 'refused' } : {}) });
      }
      throw error;
    }
  });
  return pages;
}
