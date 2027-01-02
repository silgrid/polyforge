import {
  laneOps, OwnerLocalAddress, RunsScope, TICKET_LANE_FIELDS,
  type LaneEntry, type Operation, type Principal, type RunMembers, type WorkflowRun,
} from '@polyforge/contract';
import type { Sessions } from '@polyforge/session/host';
import { LaneError, readPipelineProgress, workflow, type Guard, type Run } from '@polyforge/workflow/host';
import { butlerHandbookParts } from '../butler.ts';
import { ticketOnly } from '../ticket-only.ts';
import { ensureLaneSession, laneSessionPort, listLaneSessions } from './lane-session.ts';
import { LaneRequestError, laneAnswer, laneErrorCode, laneErrorStatus, parseLaneBody } from './lane-requests.ts';
import { answerOwnerLetter, type EngineServices } from './routes.ts';
import { scriptProgressAnswer } from './script-progress.ts';
import type { Connected } from './ticket-mail.ts';

export type ExecutionFaceFail = (status: number, message: string, extra?: Record<string, unknown>) => Error;

export type ExecutionFaceRunsCell = {
  guard: Guard;
  quotaOf?(run: Run): RunMembers['quota'];
  find(id: string): WorkflowRun;
  list(): WorkflowRun[];
  stop(id: string): Promise<WorkflowRun> | WorkflowRun;
};

export type ExecutionFaceServices = Omit<EngineServices, 'hub'> & {
  hub(profile: string): Connected;
  hubs: ReadonlyMap<string, Connected>;
  runs(): ExecutionFaceRunsCell;
  waitsFor(id: string): string[];
  sessionNamed(id: string): { name?: string } | undefined;
};

export type ExecutionFacePorts = {
  openRun(input: { name: unknown; cwd: unknown; text?: unknown; params?: unknown; project?: unknown }): Promise<WorkflowRun>;
  continueRun(id: string, input: { text?: unknown }): Promise<WorkflowRun> | WorkflowRun;
  onLibraryChange?: () => void;
  fail: ExecutionFaceFail;
};

export function stationWorkflow(factory: string, custom: string, sessions: Sessions) {
  return workflow({
    factory,
    custom,
    sessions: laneSessionPort(sessions),
    fields: TICKET_LANE_FIELDS,
    handbookParts: butlerHandbookParts,
  });
}

export function runDetailHandler(
  services: ExecutionFaceServices,
  { openRun, continueRun, fail }: Pick<ExecutionFacePorts, 'openRun' | 'continueRun' | 'fail'>,
) {
  function runOf(guard: Guard, wi: string) {
    try { return guard.get(wi); } catch { throw fail(404, `Run not open: ${wi}`); }
  }
  function scope(query: URLSearchParams) {
    const hub = services.hub(query.get('hub') ?? '');
    const project = query.get('project') ?? '';
    if (!hub.projects.rows.has(project)) throw fail(404, 'Unknown project');
    return { hub, project };
  }
  const named = (run: WorkflowRun): WorkflowRun => ({ ...run, openerName: run.opener && services.sessionNamed(run.opener)?.name });
  return {
    detail(wi: string, query: URLSearchParams) {
      const { hub, project } = query.get('hub') === RunsScope.hub ? { hub: undefined, project: RunsScope.project } : scope(query);
      const cell = hub ?? services.runs();
      const { guard } = cell;
      const run = runOf(guard, wi);
      if (run.lane.project !== project) throw fail(404, 'Unknown run');
      const members: RunMembers = {
        ...guard.members(run.wi),
        quota: cell.quotaOf?.(run),
        waits: run.session ? services.waitsFor(run.session).length : 0,
      };
      const pipelines = readPipelineProgress(guard.dir(run.wi), run.lane.header.pipelines);
      return {
        run,
        ledger: guard.ledger(run.wi),
        members,
        ...(pipelines ? { pipelines } : {}),
        ...(!hub && { about: named(services.runs().find(run.wi)) }),
      };
    },
    script(wi: string, query: URLSearchParams) {
      return scriptProgressAnswer({
        resolve(hubName, projectName) {
          if (hubName === RunsScope.hub) return { guard: services.runs().guard, project: RunsScope.project };
          const connected = services.hub(hubName);
          if (!connected.projects.rows.has(projectName)) return undefined;
          return { guard: connected.guard, project: projectName };
        },
        fail,
      }, wi, query);
    },
    listRuns(query: URLSearchParams) {
      const workflowName = query.get('workflow');
      return { runs: services.runs().list().filter(run => workflowName === null || run.workflow === workflowName).map(named) };
    },
    async startRun({ name, cwd, text, params, project }: Record<string, unknown>) {
      return named(await openRun({ name, cwd, text, params, project }));
    },
    async stopRun(id: string) {
      return named(await services.runs().stop(id));
    },
    async goOnRun(id: string, { text }: Record<string, unknown>) {
      return named(await continueRun(id, { text }));
    },
  };
}

export function ownerInboxHandlers(services: ExecutionFaceServices, fail: ExecutionFaceFail) {
  const all = () => [...services.hubs.values()].flatMap(h => [...h.projects.rows.values()]);
  return {
    list(q: URLSearchParams) {
      if (q.get('for') !== 'owner') throw fail(400, 'Expected owner inbox');
      const messages = services.mailbox.ownerInbox({ since: q.get('since') ?? undefined, unread: q.get('unread') === 'true' });
      return messages.filter(m => m.hub !== undefined && m.project !== undefined && services.hubs.get(m.hub)?.projects.rows.has(m.project));
    },
    async ack(principal: Principal, { id, reply: text }: Record<string, unknown>) {
      if (typeof id !== 'string' || (text !== undefined && typeof text !== 'string')) throw fail(400, 'Expected id and optional reply');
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
      throw fail(404, 'Message not found');
    },
  };
}

export function laneOpHandler({ services, lanes, settled, onLibraryChange, fail }: {
  services: Pick<ExecutionFaceServices, 'sessions'>;
  lanes: ReturnType<typeof workflow>['lanes'];
  settled?: Promise<unknown>;
  onLibraryChange?: () => void;
  fail: ExecutionFaceFail;
}) {
  function name(value: unknown) {
    if (typeof value !== 'string' || !value) throw fail(400, 'Expected lane name');
    return value;
  }
  return async (row: Operation, { copyId, query, body }: { copyId: string; query: URLSearchParams; body: Record<string, unknown> }) => {
    await settled;
    const payload = () => {
      try { return parseLaneBody(row, body); } catch (error) {
        if (error instanceof LaneRequestError) throw fail(400, error.message);
        throw error;
      }
    };
    try {
      const answer = await laneAnswer(row, {
        lanes, payload, name, copyId, query,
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
        onLibraryChange?.();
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
      if (error instanceof LaneRequestError) throw fail(400, error.message);
      if (error instanceof LaneError) {
        const status = laneErrorStatus(error.code);
        throw fail(status, error.message, { code: laneErrorCode(error.code),
          ...(row.method !== 'GET' ? { ok: false, outcome: 'refused' } : {}) });
      }
      throw error;
    }
  };
}
