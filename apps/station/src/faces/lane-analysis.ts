import { callEngine } from '@polyforge/execution';
import { HttpError, json, readJson, pfHttpError, type Data } from '../http.ts';
import { jsonOf, PfRefusal, type Pf } from '@polyforge/contract/host';
import type { WorkspaceScope } from '@polyforge/workspace';
import type { PageBindings, PageCall } from './page.ts';

// 主机页「工作流」的车道分析: the page asks the station of the project's AIHub (its Cell) to analyze a lane, then reads
// the record back until it settles. The station counts and checks everything; this module only routes.
//
// Reach: host page routes behind the host login cookie (verify()); a step agent never reaches them — the station's
// /lane-analysis rows refuse step and task tokens too.

const lanePattern = /^[a-z][a-z0-9-]{0,39}$/;
const idPattern = /^la_[0-9a-f]{16}$/;
const startTimeoutMs = 60_000;
const readTimeoutMs = 20_000;

export function createLaneAnalysis({ pf, scope }: { pf: Pf; scope: WorkspaceScope }): PageBindings {
  const badRequest = (message: string) => new HttpError(400, message);
  const notFound = (message: string) => new HttpError(404, message, { code: 'not-found' });

  /** The workspace that maps the project (or any, for a record read by its id) on the AIHub the request names. */
  async function placeOf(profile: unknown, project?: unknown): Promise<{ ws: string; profile: string }> {
    if (typeof profile !== 'string') throw badRequest('须指定 AIHub。');
    const pairs = await scope.pairs();
    if (!pairs) throw new HttpError(503, '暂时读不到工作空间的项目映射。');
    const mapped = pairs.find(pair => pair.profile === profile && (project === undefined || pair.project === project));
    if (!mapped) throw notFound('本机没有工作空间绑定该 AIHub 上的这个项目。');
    return { ws: mapped.workspace, profile };
  }

  async function station(op: string, at: { ws: string; profile: string }, method: string, path: string, options: { query?: string; body?: Data },
    timeoutMs: number): Promise<Data> {
    try {
      const raw = await pf.hub(op, { profile: at.profile, cwd: at.ws }, ctx => callEngine(ctx.engine, method, path, options), { timeoutMs });
      return (jsonOf(raw) ?? {}) as Data;
    } catch (error) {
      // The station's DAEMON-503 is an AIHub that keeps no run summaries: unavailable there, not a broken gateway.
      if (error instanceof PfRefusal) {
        throw pfHttpError(error, `没有完成车道分析：${error.reason() || 'pf 未能完成。'}`,
          { write: method === 'POST', ...error.code === 'DAEMON-503' ? { status: 503 } : {} });
      }
      throw error;
    }
  }

  function reply({ verify, res }: PageCall, body: Data) {
    verify();
    json(res, 200, body);
  }
  return {
    'POST /api/workflow-analyses': async call => {
      const { req, verify, origin } = call;
      // Starting one spawns a model task on the station: only the host page may ask.
      if (req.headers.origin !== origin.origin) throw new HttpError(403, '需要主机页面发起的请求（Origin）。', { ok: false, outcome: 'refused' });
      const input = await readJson(req, 4096);
      verify();
      if (typeof input.project !== 'string' || typeof input.lane !== 'string' || !lanePattern.test(input.lane)) throw badRequest('须指定项目和车道。');
      for (const key of ['version', 'since', 'until'] as const) {
        if (input[key] !== undefined && typeof input[key] !== 'string') throw badRequest(`${key} 无效。`);
      }
      const at = await placeOf(input.profile, input.project);
      const body: Data = { project: input.project, lane: input.lane, ...input.version ? { version: input.version } : {},
        ...input.since ? { since: input.since } : {}, ...input.until ? { until: input.until } : {}, ...input.allProjects === true ? { all_projects: true } : {} };
      reply(call, await station('lane analysis', at, 'POST', '/lane-analysis', { body }, startTimeoutMs));
    },
    'GET /api/workflow-analyses': async call => {
      const query = call.url.searchParams;
      const lane = query.get('lane') ?? '';
      const project = query.get('project') ?? '';
      if (!lanePattern.test(lane) || !project) throw badRequest('须指定项目和车道。');
      const at = await placeOf(query.get('profile'), project);
      reply(call, await station('lane analyses', at, 'GET', '/lane-analysis', { query: new URLSearchParams({ project, lane }).toString() }, readTimeoutMs));
    },
    'GET /api/workflow-analyses/{id}': async call => {
      const id = call.params.id;
      if (!idPattern.test(id)) throw notFound('分析不存在。');
      const query = call.url.searchParams;
      const at = await placeOf(query.get('profile'));
      reply(call, await station('lane analysis', at, 'GET', `/lane-analysis/${id}`, {}, readTimeoutMs));
    },
  };
}
