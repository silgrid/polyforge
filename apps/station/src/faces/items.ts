import { api, decode, jsonOf, protocol, settled, wire, type Pf } from '@polyforge/contract/host';
import { fleetLive, machinesList, projectsGet, usersList } from '@polyforge/hub';
import { readRegistry, readWhoami, type DefaultHub } from '@polyforge/hub/host';
import { createMemoryCommentService, createMemoryService, type MemorySource, type MemoryWriter } from '@polyforge/memory/host';
import { fileComment, fileNoteList, fileShow, queue } from '@polyforge/workitem';
import { createDashboardService, createWork, createWorkItemsService, prepareWork,
  type ReadAt, type WorkInput, type WorkReads, type WorkSource } from '@polyforge/workitem/host';
import type { WorkspaceScope } from '@polyforge/workspace';
import { emptyLocalCardFacts, runCard, type CardsReply, type LocalCardFacts, type WorkflowRun, type PrepAction, type Service } from '@polyforge/contract';
import type { WorkContext } from '@polyforge/contract/host';
import type { AihubClient } from '@polyforge/hub';
import { opsStatus, override, taskList, taskShow } from '@polyforge/execution';
import type { CallContext } from '@polyforge/execution';
import { checkPlacementProject } from '@polyforge/workspace';
import { memoryComment, memoryJSONWithContent, readMemory, recall } from '@polyforge/memory';
import { watchOnce, watchTranscript } from '@polyforge/execution';
import { HttpError, readJson, verifyRefusal, writeError, type Data } from '../http.ts';
import { httpErrorOf } from './http.ts';
import { page, type PageBindings, type PageCall, type PageHandler } from './page.ts';
import { PfError } from '@polyforge/kernel';

const agentPages = 5;
const comment = (raw: Uint8Array | null) => decode(api.ThreadComment, Buffer.from(raw ?? []).toString('utf8'));

export function memorySource(pf: Pf): MemorySource & MemoryWriter {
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
    comment: (at, id, req) => settled(pf.hub('memory comment', at, async ctx => comment(await memoryComment(ctx, { id, req })), { timeoutMs: 60_000 })),
  };
}

export function laneNamesOf(
  ready: Promise<unknown>,
  lanes: { list: () => Promise<readonly { name: string; error?: string; source?: string }[]> },
): () => Promise<ReadonlySet<string>> {
  return async () => {
    await ready;
    const rows = await lanes.list();
    return new Set(rows.filter(row => !row.error && row.source !== 'registry').map(({ name }) => name));
  };
}

export function items(pf: Pf, cwd: string, scope: WorkspaceScope, builtin: (() => Promise<DefaultHub>) | undefined,
  { now, machinesRevision, localCards, laneNames, runs, retryClaimed, closed, ...limits }: { now?: () => number; machinesRevision?: (profile: string) => number; jobsShareMs?: number; listTimeoutMs?: number;
    localCards?: (profile: string) => Promise<LocalCardFacts> | LocalCardFacts;
    laneNames?: () => Promise<ReadonlySet<string> | null> | ReadonlySet<string> | null;
    runs?: () => WorkflowRun[];
    retryClaimed?: (profile: string, wi: string) => unknown;
    closed?: (profile: string, project: string, wi: string) => unknown } = {}): PageBindings {
  const reopened = (profile: string, { wi, action }: { wi: string; action: PrepAction }) => action === 'submit' ? retryClaimed?.(profile, wi) : undefined;
  const call = <R>(op: string, { profile, cwd, timeoutMs, signal }: ReadAt, run: (ctx: WorkContext<AihubClient>, cli: CallContext) => Promise<R>) =>
    settled(pf.hub(op, { profile, cwd }, run, { timeoutMs, signal }));
  const reads: WorkReads = {
    queue: (at, input) => call('queue', at, async ctx => jsonOf(await queue(ctx, input))),
    show: (at, ref, events) => call('file show', at, async ctx => jsonOf((await fileShow(ctx, { ref, deps: false, events })).wi)),
    status: at => call('ops status', at, async ctx => jsonOf(await opsStatus(ctx))),
    watch: (at, wi) => call('watch', at, async ctx => wire(protocol.WatchSnapshot, await watchOnce(ctx, { wi, after: 0 }))),
  };
  const board = createDashboardService({ cwd, builtin, now, machinesRevision, source: {
    ...reads,
    registry: () => readRegistry(pf, cwd),
    whoami: at => readWhoami(pf, at, at.timeoutMs),
    live: (at, input) => call('fleet live', at, async ctx => (await fleetLive(ctx, input)).live),
    machines: at => call('machines list', at, async ctx => jsonOf(await machinesList(ctx))),
    users: at => call('users list', at, async ctx => jsonOf(await usersList(ctx))),
    agents: at => call('agents list', at, async ({ hub }) => {
      const agents: api.AgentEntry[] = [];
      let after = '', pages = 0;
      do {
        const answer = await hub.listAgents({ limit: '200', ...(after && { after }) });
        agents.push(...answer.agents ?? []);
        after = answer.next_cursor ?? '';
      } while (after && ++pages < agentPages);
      return { agents, more: Boolean(after) };
    }),
  } });
  const source: WorkSource = {
    ...reads,
    localCards: at => localCards?.(at.profile) ?? emptyLocalCardFacts(),
    ...(laneNames ? { laneNames } : {}),
    queue: (at, input) => call('queue', at, async (ctx, cli) => {
      await cli.routedCellMapping();
      return jsonOf(await queue(ctx, input));
    }),
    tasks: at => call('task list', at, async ctx => jsonOf(await taskList(ctx))),
    task: (at, id) => call('task show', at, async ctx => jsonOf(await taskShow(ctx, { id }))),
    notes: (at, ref) => call('file note list', at, async ctx => wire(api.RunNotesList, await fileNoteList(ctx, { ref }))),
    transcript: (at, input) => call('watch transcript', at, async ctx => jsonOf(await watchTranscript(ctx, input))),
    override: (at, input) => call(input.step ? 'override write' : 'override', at, async ctx => jsonOf((await override(ctx, input)).raw)),
    create: (at, input) => call('file create', at, async (ctx, cli) => {
      await checkPlacementProject(cli, 'file create', input.project);
      return createWork(ctx, cli, input);
    }),
    comment: (at, ref, req) => call('file comment', at, async ctx => comment(await fileComment(ctx, { ref, req }))),
    prep: (at, input) => call({ submit: 'submit', confirm: 'file analysis confirm', close: 'wrap' }[input.action], at, async (ctx, cli) => reopened(at.profile, input) ?? prepareWork(ctx, cli,
      { ...input, onClosed: project => { closed?.(at.profile, project, input.wi); } })),
  };
  const work = createWorkItemsService(source, scope, limits);
  const cards: typeof work = async (...call) => {
    const body = await work(...call) as CardsReply, running = (runs?.() ?? []).flatMap(run => runCard(run) ?? []);
    return running.length ? { ...body, cards: [...body.cards ?? [], ...running] } : body;
  };
  const memory = page(createMemoryService(memorySource(pf), scope), ({ url, params, verify }) => ({ query: url.searchParams, id: params.id, verify }));
  const dashboard = (part: Parameters<typeof board>[1]['part']) => page(board, ({ url, verify }) => ({ part, query: url.searchParams, verify }));
  const read = (kind: Extract<WorkInput, { query: URLSearchParams }>['kind'], service = work) =>
    page(service, ({ url, params, verify }) => ({ kind, query: url.searchParams, id: params.id, verify }));
  const write = <I>(service: Service<I, Data | null>, input: (body: Data, verify: () => void, params: PageCall['params']) => I, limit?: number): PageHandler => async call => {
    const verify = () => verifyRefusal(call.verify);
    try {
      await page(service, async ({ req, url, params }) => {
        call.verify();
        if (url.searchParams.size) throw new HttpError(400, '查询参数无效。');
        return input(await readJson(req, limit), verify, params);
      })(call);
    } catch (error) { throw writeError(error instanceof PfError ? httpErrorOf(error) : error); }
  };
  const workWrite = (kind: 'prep' | 'override' | 'work-items', limit: number) => write(work, (body, verify) => ({ kind, body, verify }), limit);
  return {
    'GET /api/dashboard/item': dashboard('item'),
    'GET /api/dashboard/machines': dashboard('machines'),
    'GET /api/dashboard/live': dashboard('live'),
    'GET /api/dashboard/agents': dashboard('agents'),
    'GET /api/memory': memory,
    'GET /api/memory/{id}': memory,
    'POST /api/memory/{id}/comments': write(createMemoryCommentService(memorySource(pf), scope), (body, verify, { id }) => ({ id: id!, body, verify })),
    'GET /api/polyforge/work-items': read('work-items'),
    'POST /api/polyforge/work-items': workWrite('work-items', 768 * 1024),
    'GET /api/polyforge/work-items/{id}': read('work-items'),
    'POST /api/polyforge/work-items/{id}/comments': write(work, (body, verify, { id }) => ({ kind: 'comments' as const, id: id!, body, verify })),
    'GET /api/polyforge/tasks': read('tasks'),
    'GET /api/polyforge/tasks/{id}': read('tasks'),
    'GET /api/polyforge/cards': read('cards', cards),
    'GET /api/polyforge/watch': read('watch'),
    'POST /api/polyforge/prep': workWrite('prep', 112 * 1024),
    'GET /api/polyforge/override': read('override'),
    'POST /api/polyforge/override': workWrite('override', 4096),
    'GET /api/polyforge/transcript': read('transcript'),
  };
}
