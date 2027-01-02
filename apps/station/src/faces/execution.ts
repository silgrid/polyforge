import {
  laneOps, ownerInbox, OwnerLocalAddress, pageRuns, RunsScope, TICKET_LANE_FIELDS,
  type LaneCopySummary, type LaneEntry, type Operation, type RunMembers, type WorkflowRun,
} from '@polyforge/contract';
import { topics } from '@polyforge/events';
import { answerOwnerLetter, butlerHandbookParts, ensureLaneSession, laneSessionPort, listLaneSessions, ticketOnly } from '@polyforge/execution';
import { attachDraftEditing } from '@polyforge/session/host';
import { LaneError, readPipelineProgress, workflow } from '@polyforge/workflow/host';
import { pageKey } from './http.ts';
import { HttpError, json, readJson, refused, writeError, type Data } from '../http.ts';
import { continueRun, openRun } from '../engine/runs.ts';
import type { RunsCell, StationServices } from '../services.ts';
import { LaneRequestError, laneAnswer, laneErrorCode, laneErrorStatus, parseLaneBody } from './lane-requests.ts';
import { scriptProgressAnswer } from './script-progress.ts';
import type { PageBindings, PageCall } from './page.ts';

export function stationWorkflow(factory: string, custom: string, sessions: StationServices['sessions']) {
  return workflow({
    factory,
    custom,
    sessions: laneSessionPort(sessions),
    fields: TICKET_LANE_FIELDS,
    handbookParts: butlerHandbookParts,
  });
}

export function executionPages(services: StationServices, { lanes, settled }: {
  lanes: ReturnType<typeof workflow>['lanes']; settled?: Promise<unknown>;
}): PageBindings {
  function runOf(guard: RunsCell['guard'], wi: string) {
    try { return guard.get(wi); } catch { throw new HttpError(404, `Run not open: ${wi}`); }
  }
  function scope({ url }: PageCall) {
    const hub = services.hub(url.searchParams.get('hub') ?? '');
    const project = url.searchParams.get('project') ?? '';
    if (!hub.projects.rows.has(project)) throw new HttpError(404, 'Unknown project');
    return { hub, project };
  }
  const pages: PageBindings = {
    'GET /api/polyforge/runs/{wi}': call => {
      const { hub, project } = call.url.searchParams.get('hub') === RunsScope.hub ? { hub: undefined, project: RunsScope.project } : scope(call);
      const cell = hub ?? services.runs();
      const { guard } = cell, run = runOf(guard, call.params.wi);
      if (run.lane.project !== project) throw new HttpError(404, 'Unknown run');
      const members: RunMembers = {
        ...guard.members(run.wi),
        quota: cell.quotaOf?.(run),
        waits: run.session ? services.waitsFor(run.session).length : 0,
      };
      const pipelines = readPipelineProgress(guard.dir(run.wi), run.lane.header.pipelines);
      json(call.res, 200, {
        run,
        ledger: guard.ledger(run.wi),
        members,
        ...(pipelines ? { pipelines } : {}),
        ...(!hub && { about: named(services.runs().find(run.wi)) }),
      });
    },
    'GET /api/polyforge/runs/{wi}/script': call => {
      const answer = scriptProgressAnswer({
        resolve(hubName, projectName) {
          if (hubName === RunsScope.hub) return { guard: services.runs().guard, project: RunsScope.project };
          const connected = services.hub(hubName);
          if (!connected.projects.rows.has(projectName)) return undefined;
          return { guard: connected.guard, project: projectName };
        },
        fail: (status, message) => new HttpError(status, message),
      }, call.params.wi, call.url.searchParams);
      json(call.res, 200, answer as Data);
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
  const named = (run: WorkflowRun): WorkflowRun => ({ ...run, openerName: run.opener && services.sessionNamed(run.opener)?.name });
  bind(pageRuns.list, async ({ url }) => {
    const workflow = url.searchParams.get('workflow');
    return { runs: services.runs().list().filter(run => workflow === null || run.workflow === workflow).map(named) };
  });
  bind(pageRuns.start, async (_, { name, cwd, text, params, project }) => named(await openRun(services, { name, cwd, text, params, project })));
  bind(pageRuns.stop, async ({ params }) => named(await services.runs().stop(params.id)));
  bind(pageRuns.goOn, async ({ params }, { text }) => named(await continueRun(services, params.id, { text })));
  const all = () => [...services.hubs.values()].flatMap(h => [...h.projects.rows.values()]);
  bind(ownerInbox.list, async ({ url }) => {
    const q = url.searchParams;
    if (q.get('for') !== 'owner') throw new HttpError(400, 'Expected owner inbox');
    const messages = services.mailbox.ownerInbox({ since: q.get('since') ?? undefined, unread: q.get('unread') === 'true' });
    return messages.filter(m => m.hub !== undefined && m.project !== undefined && services.hubs.get(m.hub)?.projects.rows.has(m.project));
  });
  bind(ownerInbox.ack, async ({ principal }, { id, reply: text }) => {
    if (typeof id !== 'string' || (text !== undefined && typeof text !== 'string')) throw new HttpError(400, 'Expected id and optional reply');
    for (const { pair } of all()) {
      const scope = { hub: pair.profile, project: pair.project };
      const found = await services.mailbox.message(scope, id);
      if (!found || found.to === OwnerLocalAddress) continue;
      return answerOwnerLetter(services, scope, found, text);
    }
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
  for (const row of Object.values(laneOps)) bind(row, async (call, body) => {
    await settled;
    const payload = () => {
      try { return parseLaneBody(row, body); } catch (error) {
        if (error instanceof LaneRequestError) throw new HttpError(400, error.message);
        throw error;
      }
    };
    try {
      const answer = await laneAnswer(row, {
        lanes, payload, name, copyId: call.params.id, query: call.url.searchParams,
        hooks: {
          ensureSession: async session => {
            await lanes.reconcile();
            return await ensureLaneSession(services.sessions, session);
          },
          workflowSessions: sessionsQuery => {
            const workflowId = sessionsQuery.get('id');
            return listLaneSessions(services.sessions, { ...(workflowId ? { id: workflowId } : {}) });
          },
        },
      });
      if (row.method !== 'GET') {
        services.bus.publish(topics.library('workflow'), 'copy.changed', { kind: 'workflow' });
      }
      if (row === laneOps.copies) {
        const { copies } = answer as { copies: LaneCopySummary[] };
        return { copies: attachDraftEditing(copies, services.sessions.libraryEditing('workflow')) };
      }
      if (row === laneOps.list) {
        const { lanes: rows } = answer as { lanes: LaneEntry[] };
        return {
          lanes: rows.map(lane => ({
            ...lane,
            ...(lane.header && ticketOnly.needs(lane.header) && { ticketOnly: true }),
          })),
        };
      }
      return answer;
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
