import { laneOps, ownerInbox, pageRuns, type LaneCopySummary, type Operation } from '@polyforge/contract';
import { laneOpHandler, ownerInboxHandlers, runDetailHandler, stationWorkflow } from '@polyforge/execution';
import { attachDraftEditing } from '@polyforge/session/host';
import type { workflow } from '@polyforge/workflow/host';
import { continueRun, openRun } from '../engine/runs.ts';
import { HttpError, json, readJson, refused, writeError, type Data } from '../http.ts';
import type { StationServices } from '../services.ts';
import { pageKey } from './http.ts';
import type { PageBindings, PageCall } from './page.ts';

export { stationWorkflow };

export function executionPages(services: StationServices, { lanes, settled }: {
  lanes: ReturnType<typeof workflow>['lanes']; settled?: Promise<unknown>;
}): PageBindings {
  const fail = (status: number, message: string, extra?: Data) => new HttpError(status, message, extra);
  const runs = runDetailHandler(services, {
    openRun: input => openRun(services, input),
    continueRun: (id, input) => continueRun(services, id, input),
    fail,
  });
  const inbox = ownerInboxHandlers(services, fail);
  const handleLane = laneOpHandler({
    services, lanes, settled,
    onLibraryChange: () => services.libraryEvents.notify('workflow'),
    fail,
  });
  const pages: PageBindings = {
    'GET /api/polyforge/runs/{wi}': call => {
      json(call.res, 200, runs.detail(call.params.wi, call.url.searchParams));
    },
    'GET /api/polyforge/runs/{wi}/script': call => {
      json(call.res, 200, runs.script(call.params.wi, call.url.searchParams) as Data);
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
  bind(pageRuns.list, async ({ url }) => runs.listRuns(url.searchParams));
  bind(pageRuns.start, async (_, body) => runs.startRun(body));
  bind(pageRuns.stop, async ({ params }) => runs.stopRun(params.id));
  bind(pageRuns.goOn, async ({ params }, body) => runs.goOnRun(params.id, body));
  bind(ownerInbox.list, async ({ url }) => inbox.list(url.searchParams));
  bind(ownerInbox.ack, async ({ principal }, body) => inbox.ack(principal, body));
  for (const row of Object.values(laneOps)) bind(row, async (call, body) => {
    const answer = await handleLane(row, { copyId: call.params.id, query: call.url.searchParams, body });
    if (row === laneOps.copies) {
      const { copies } = answer as { copies: LaneCopySummary[] };
      return { copies: attachDraftEditing(copies, services.sessions.libraryEditing('workflow')) };
    }
    return answer;
  });
  return pages;
}
