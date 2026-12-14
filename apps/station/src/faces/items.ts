import { api, jsonOf, protocol, settled, wire, type Pf } from '@polyforge/contract/host';
import { runView } from '@polyforge/execution';
import { fleetLive, machinesList, projectsGet, projectsList } from '@polyforge/hub';
import { readRegistry, readWhoami, type DefaultHub } from '@polyforge/hub/host';
import { GoRawJSON, PfError } from '@polyforge/kernel';
import { createMemoryService, type MemorySource } from '@polyforge/memory/host';
import { fileNoteList, fileShow, queue } from '@polyforge/workitem';
import { createDashboardService, createWork, createWorkItemsService, prepareWork,
  type ReadAt, type WorkInput, type WorkReads, type WorkSource } from '../../../../packages/workitem/index.ts';
import type { WorkspaceScope } from '@polyforge/workspace';
import type { WorkContext } from '@polyforge/contract/host';
import type { AihubClient } from '@polyforge/hub';
import { opsStatus, override, taskList, taskShow } from '@polyforge/execution';
import type { CwdContext, PlacementContext } from '@polyforge/workspace';
import { checkPlacementProject } from '@polyforge/workspace';
import { memoryJSONWithContent, readMemory, recall } from '@polyforge/memory';
import { watchOnce, watchTranscript } from '@polyforge/execution';
import { lanesAt } from '@polyforge/workflow';
import { cwdWorkspace } from '@polyforge/workspace';
import { HttpError, readJson, writeError } from '../http.ts';
import { page, type PageBindings, type PageHandler } from './page.ts';

export function memorySource(pf: Pf): MemorySource {
  const options = (signal?: AbortSignal) => ({ signal, timeoutMs: 5000 });
  return {
    recall: (at, input, signal) => pf.hub('recall', at, async (ctx, cli) => {
      await checkPlacementProject(cli, 'recall', at.project);
      return jsonOf(await recall(ctx, { ...input, project: at.project, any: false, type: '', tags: '', writerKind: '' }));
    }, options(signal)),
    project: (at, signal) => pf.hub('projects get', at, async ctx => jsonOf(await projectsGet(ctx, { project: at.project })), options(signal)),
    show: (at, id, signal) => pf.hub('memory show', at, async ctx => {
      const { meta, body } = await readMemory(ctx, id);
      return jsonOf(memoryJSONWithContent(meta, body));
    }, options(signal)),
  };
}

export function items(pf: Pf, cwd: string, scope: WorkspaceScope, builtin: (() => Promise<DefaultHub>) | undefined,
  { now, ...limits }: { now?: () => number; jobsShareMs?: number; listTimeoutMs?: number } = {}): PageBindings {
  // What the station's in-process bodies use of the call context pf hands them: the placement and cwd faces plus
  // the workflow directory and the analysis gate. The context class itself still lives in pf (polyforge#572 T2D).
  type LocalCalls = PlacementContext & CwdContext & {
    workflowsDir(): Promise<string | null>;
    needsAnalysis(project: string, bundle: string): Promise<boolean>;
  };
  const call = <R>(op: string, { profile, cwd, timeoutMs, signal }: ReadAt, run: (ctx: WorkContext<AihubClient>, cli: LocalCalls) => Promise<R>) =>
    settled(pf.hub(op, { profile, cwd }, run, { timeoutMs, signal }));
  const reads: WorkReads = {
    queue: (at, input) => call('queue', at, async ctx => jsonOf(await queue(ctx, input))),
    show: (at, ref) => call('file show', at, async ctx => jsonOf((await fileShow(ctx, { ref, deps: false })).wi)),
    status: at => call('ops status', at, async ctx => jsonOf(await opsStatus(ctx))),
    watch: (at, wi) => call('watch', at, async ctx => wire(protocol.WatchSnapshot, await watchOnce(ctx, { wi, after: 0 }))),
  };
  const board = createDashboardService({ cwd, scope, builtin, now, source: {
    ...reads,
    registry: () => readRegistry(pf, cwd),
    whoami: at => readWhoami(pf, at, at.timeoutMs),
    projects: at => call('projects list', at, async ctx => jsonOf(await projectsList(ctx, { showDeactivated: true }))),
    project: (at, project) => call('projects get', at, async ctx => jsonOf(await projectsGet(ctx, { project }))),
    live: (at, input) => call('fleet live', at, async ctx => (await fleetLive(ctx, input)).live),
    machines: at => call('machines list', at, async ctx => jsonOf(await machinesList(ctx))),
  } });
  const source: WorkSource = {
    ...reads, runView,
    // Workspace lists require a routed mapping; the dashboard reads all projects visible to the key.
    queue: (at, input) => call('queue', at, async (ctx, cli) => {
      await cli.routedCellMapping();
      return jsonOf(await queue(ctx, input));
    }),
    tasks: at => call('task list', at, async ctx => jsonOf(await taskList(ctx))),
    task: (at, id) => call('task show', at, async ctx => jsonOf(await taskShow(ctx, { id }))),
    notes: (at, ref) => call('file note list', at, async ctx => wire(api.RunNotesList, await fileNoteList(ctx, { ref }))),
    lane: (at, lane) => call('workflows show', at, async (_, cli) => {
      const factory = await cli.workflowsDir();
      if (!factory) return;
      const { workspace } = await cwdWorkspace(cli, at.cwd);
      const { header } = await lanesAt(factory, workspace ?? '').read(lane);
      return { name: header.lane, max_rewinds: header.max_rework, steps: header.steps };
    }),
    transcript: (at, input) => call('watch transcript', at, async ctx => jsonOf(await watchTranscript(ctx, input))),
    override: (at, input) => call(input.step ? 'override write' : 'override', at, async ctx => jsonOf((await override(ctx, input)).raw)),
    create: (at, input) => call('file create', at, async (ctx, cli) => {
      await checkPlacementProject(cli, 'file create', input.project);
      return createWork(ctx, cli, input);
    }),
    prep: (at, input) => call(`file analysis ${input.action}`, at, ctx => prepareWork(ctx, input)),
  };
  const work = createWorkItemsService(source, scope, limits);
  const memory = page(createMemoryService(memorySource(pf), scope), ({ url, params, verify }) => ({ query: url.searchParams, id: params.id, verify }));
  const dashboard = (part: Parameters<typeof board>[1]['part']) => page(board, ({ url, verify }) => ({ part, query: url.searchParams, verify }));
  const read = (kind: Extract<WorkInput, { query: URLSearchParams }>['kind']) =>
    page(work, ({ url, params, verify }) => ({ kind, query: url.searchParams, id: params.id, verify }));
  const write = (kind: 'prep' | 'override' | 'work-items', limit: number): PageHandler => async call => {
    const verify = () => {
      try { call.verify(); } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        throw new PfError(`HTTP-${error.status}`, error.message, new GoRawJSON(JSON.stringify(error.extra)));
      }
    };
    try {
      await page(work, async ({ req, url }) => {
        call.verify();
        if (url.searchParams.size) throw new HttpError(400, '查询参数无效。');
        return { kind, body: await readJson(req, limit), verify };
      })(call);
    } catch (error) { throw writeError(error); }
  };
  return {
    'GET /api/dashboard': dashboard('overview'),
    'GET /api/dashboard/active': dashboard('active'),
    'GET /api/dashboard/item': dashboard('item'),
    'GET /api/dashboard/progress': dashboard('progress'),
    'GET /api/dashboard/project': dashboard('project'),
    'GET /api/dashboard/machines': dashboard('machines'),
    'GET /api/dashboard/live': dashboard('live'),
    'GET /api/memory': memory,
    'GET /api/memory/{id}': memory,
    'GET /api/polyforge/work-items': read('work-items'),
    'POST /api/polyforge/work-items': write('work-items', 768 * 1024),
    'GET /api/polyforge/work-items/{id}': read('work-items'),
    'GET /api/polyforge/tasks': read('tasks'),
    'GET /api/polyforge/tasks/{id}': read('tasks'),
    'GET /api/polyforge/cards': read('cards'),
    'GET /api/polyforge/running': read('running'),
    'GET /api/polyforge/watch': read('watch'),
    'GET /api/polyforge/run': read('run'),
    'POST /api/polyforge/prep': write('prep', 112 * 1024),
    'GET /api/polyforge/override': read('override'),
    'POST /api/polyforge/override': write('override', 4096),
    'GET /api/polyforge/transcript': read('transcript'),
  };
}
