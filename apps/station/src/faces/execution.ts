import { laneOps, ownerInbox, type LaneFiles, type Operation } from '@polyforge/contract';
import { ownerReply } from '@polyforge/execution';
import { workflow } from '@polyforge/workflow';
import { pageKey } from './http.ts';
import { HttpError, json, readJson, record, type Data } from '../http.ts';
import { owner, type StationServices } from '../services.ts';
import type { PageBindings, PageCall } from './page.ts';

export function executionPages(services: StationServices, factory: string, registered: (workspace: string) => boolean): PageBindings {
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
      const body = row.method === 'GET' ? {} : await readJson(call.req, 8 << 20);
      call.verify();
      if (row.method !== 'GET' && call.req.headers.origin !== call.origin.origin) throw new HttpError(403, '需要主机页面发起的请求（Origin）。');
      const answer = await run(call, body);
      call.verify();
      json(call.res, 200, (answer ?? { ok: true }) as Data);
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
    return messages.filter(m => services.hubs.get(m.hub)?.projects.rows.has(m.project));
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
  for (const row of Object.values(laneOps)) bind(row, async ({ url }, body) => {
    const project = url.searchParams.get('project'), workspace = url.searchParams.get('workspace');
    const match = all().find(({ pair }) => pair.project === project && pair.workspace === workspace);
    const source = match?.source ?? (project === '' && workspace && registered(workspace) ? workflow({ factory, workspace, version: 1 }) : undefined);
    if (!source) throw new HttpError(403, 'Workspace or project out of scope');
    const { lanes } = source;
    switch (row) {
      case laneOps.list: return { lanes: await lanes.list() };
      case laneOps.read: return lanes.read(name(url.searchParams.get('name')));
      case laneOps.write: {
        const files = record(body.files);
        if (!files || Object.values(files).some(v => typeof v !== 'string')) throw new HttpError(400, 'Expected lane files');
        return lanes.write(name(body.name), files as LaneFiles);
      }
      case laneOps.copy: return lanes.copy(name(body.name), name(body.target));
      case laneOps.reset: return lanes.reset(name(body.name));
      case laneOps.publish: return lanes.publish(name(body.name));
      case laneOps.install:
        if (typeof body.version !== 'number' || !Number.isInteger(body.version)) throw new HttpError(400, 'Expected version');
        return lanes.install(name(body.name), body.version);
    }
  });
  return pages;
}
