import { callEngine } from '@polyforge/pf-cli/transport';
import { HttpError, json, readJson } from '../../../apps/workstation/service/http.ts';
import type { Data } from '../../../apps/workstation/service/http.ts';
import { jsonOf, pfHttpError, PfRefusal } from '../../../apps/workstation/service/station-pf.ts';
import type { Pf } from '../../../apps/workstation/service/station-pf.ts';
import type { RouteHandler, WorkspaceScope } from '../../../apps/workstation/service/workspace-index.ts';

// 主机页「工作流」的车道分析: the page asks the station of the workspace's AIHub (its Cell) to analyze a lane, then reads
// the record back until it settles. The station counts and checks everything; this module only routes.
//
// Reach: host page routes behind the host login cookie (verify()); a step agent never reaches them — the station's
// /lane-analysis rows refuse step and task tokens too.

const lanePattern = /^[a-z][a-z0-9-]{0,39}$/;
const idPattern = /^la_[0-9a-f]{16}$/;
const startTimeoutMs = 60_000;
const readTimeoutMs = 20_000;

export function createLaneAnalysis({ pf, scope }: { pf: Pf; scope: WorkspaceScope }): { handle: RouteHandler } {
  const badRequest = (message: string) => new HttpError(400, message);
  const notFound = (message: string) => new HttpError(404, message, { code: 'not-found' });

  /** The (workspace, AIHub, project) the request names, when the workspace maps that project there. */
  async function placeOf(workspace: unknown, profile: unknown, project?: unknown): Promise<{ ws: string; profile: string }> {
    if (typeof workspace !== 'string' || typeof profile !== 'string') throw badRequest('须指定工作空间和 AIHub。');
    const pairs = await scope.pairs(workspace);
    if (!pairs) throw new HttpError(503, '暂时读不到工作空间的项目映射。');
    const mapped = pairs.filter(pair => pair.profile === profile && (project === undefined || pair.project === project));
    if (!mapped.length) throw notFound('这个工作空间没有在该 AIHub 上映射这个项目。');
    return { ws: workspace, profile };
  }

  async function station(op: string, at: { ws: string; profile: string }, method: string, path: string, options: { query?: string; body?: Data },
    timeoutMs: number): Promise<Data> {
    try {
      const raw = await pf.cell(op, { profile: at.profile, cwd: at.ws }, ctx => callEngine(ctx.engine, method, path, options), { timeoutMs });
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

  const handle: RouteHandler = async (req, res, url, { verify, origin }) => {
    const path = url.pathname;
    if (path !== '/api/workflow-analyses' && !path.startsWith('/api/workflow-analyses/')) return false;
    const reply = (body: Data) => { verify(); json(res, 200, body); return true; };
    const query = url.searchParams;
    if (path === '/api/workflow-analyses' && req.method === 'POST') {
      // Starting one spawns a model task on the station: only the host page may ask.
      if (req.headers.origin !== origin.origin) throw new HttpError(403, '需要主机页面发起的请求（Origin）。', { ok: false, outcome: 'refused' });
      const input = await readJson(req, 4096);
      verify();
      if (typeof input.project !== 'string' || typeof input.lane !== 'string' || !lanePattern.test(input.lane)) throw badRequest('须指定项目和车道。');
      for (const key of ['version', 'since', 'until'] as const) {
        if (input[key] !== undefined && typeof input[key] !== 'string') throw badRequest(`${key} 无效。`);
      }
      const at = await placeOf(input.workspace, input.profile, input.project);
      const body: Data = { project: input.project, lane: input.lane, ...input.version ? { version: input.version } : {},
        ...input.since ? { since: input.since } : {}, ...input.until ? { until: input.until } : {}, ...input.allProjects === true ? { all_projects: true } : {} };
      return reply(await station('lane analysis', at, 'POST', '/lane-analysis', { body }, startTimeoutMs));
    }
    if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
    if (path === '/api/workflow-analyses') {
      const lane = query.get('lane') ?? '';
      const project = query.get('project') ?? '';
      if (!lanePattern.test(lane) || !project) throw badRequest('须指定项目和车道。');
      const at = await placeOf(query.get('workspace'), query.get('profile'), project);
      return reply(await station('lane analyses', at, 'GET', '/lane-analysis', { query: new URLSearchParams({ project, lane }).toString() }, readTimeoutMs));
    }
    const id = path.slice('/api/workflow-analyses/'.length);
    if (!idPattern.test(id)) throw notFound('分析不存在。');
    const at = await placeOf(query.get('workspace'), query.get('profile'));
    return reply(await station('lane analysis', at, 'GET', `/lane-analysis/${id}`, {}, readTimeoutMs));
  };
  return { handle };
}
