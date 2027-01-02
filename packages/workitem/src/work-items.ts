import { AsyncLocalStorage } from 'node:async_hooks';
import {
  deriveWorkItemState, object as record, threadComment, validWorkItem, type Service,
} from '@polyforge/contract';
import { wistatus, type api } from '@polyforge/contract/host';
import { failure, PfError } from '@polyforge/kernel';
import {
  cellOutOfScope, cellsOf, isProfile, isProject, noPairs, pairOutOfScope, scopePairs, scopeUnavailable,
  workspaceParam, type WorkspaceScope,
} from '@polyforge/workspace';
import { cardFactsFor, readHostLaneNames } from './card-facts.ts';
import { heldStep } from './card-rows.ts';
import { cellOrDeleted, probeDeletedWorkItem, projectDeletedFailure } from './deleted-project.ts';
import { refused, type Data, type ReadAt } from './service.ts';
import { cards, listing, localFacts, tasks } from './work-cards.ts';
import {
  cellFor, findWork, jobsShare, listTimeout, readTimeout, shared,
  type WorkCtx, type WorkInput, type WorkSource,
} from './work-ctx.ts';
import { cursorRefused, listCursor, viewDisplays } from './work-paging.ts';
import {
  cappedText, decoded, declined, distinctPairs, lastStop, matches, pfMessage, taskId, taskRow, taskUnavailable,
  workComments, workMissing, workNotes, workOutOfScope, workRef, workUnavailable,
  type Run, type Target,
} from './work-rows.ts';
import { dispatchView, transcript, transcriptSelection, watchRead } from './work-watch.ts';
import { handleWrite } from './work-writes.ts';

export type { WorkInput, WorkSource } from './work-ctx.ts';
export {
  cappedText, moment, precedes, slugProject, waitingFor, workComments, workNotes, workRow, type Place,
} from './work-rows.ts';
export { jobState, watchElsewhere, watchNote, watchStatus } from './work-watch.ts';
export { createWork, prepareWork } from './work-writes.ts';

const bodyCap = 256 * 1024;
const notesUnavailable = '无法读取此工单的运行记录';

export function createWorkItemsService(source: WorkSource, scope: WorkspaceScope,
  { listTimeoutMs = listTimeout, jobsShareMs = jobsShare, cwd = '', hasCell }: {
    listTimeoutMs?: number; jobsShareMs?: number; cwd?: string; hasCell?: (profile: string) => Promise<boolean>;
  } = {}): Service<WorkInput, Data> {
  const overriding = new Set<string>();
  const creating = new Set<string>();
  /** Cancellation drops queued work, but a write already admitted must run to completion. */
  const reading = new AsyncLocalStorage<AbortSignal>();

  const at = ({ profile, cwd }: Target, timeoutMs = readTimeout): ReadAt => ({ profile, cwd, timeoutMs, signal: reading.getStore() });
  const watch = (target: Target, wi: string) => source.watch(at(target), wi);
  const sharedStatus = shared<Run>(reading, jobsShareMs);
  const sharedCards = shared<Data>(reading, jobsShareMs);
  const ctx: WorkCtx = {
    source, scope, listTimeoutMs, jobsShareMs, cwd, hasCell,
    overriding, creating, reading, at, watch, sharedStatus, sharedCards,
  };

  async function read({ kind, id, query, verify }: Extract<WorkInput, { query: URLSearchParams }>) {
    verify();
    const single = id || kind === 'watch' || kind === 'override' || kind === 'transcript';
    const allowed = kind === 'transcript' ? ['workspace', 'profile', 'wi', 'step', 'round', 'spawn', 'after', 'limit']
      : kind === 'watch' || kind === 'override' ? ['workspace', 'profile', 'wi']
      : id ? ['workspace', 'profile'] : kind === 'work-items' ? ['workspace', 'profile', 'project', 'status', 'cursor']
        : ['workspace', 'profile', 'project'];
    for (const key of query.keys()) {
      if (!allowed.includes(key) || query.getAll(key).length !== 1) throw refused(400, '查询参数无效。');
    }
    const view = query.get('status') ?? 'active';
    if (!viewDisplays(view)) throw refused(400, '工单状态筛选无效。');
    const cursor = query.get('cursor');
    if (cursor !== null && !listCursor.test(cursor)) throw refused(400, cursorRefused);
    const wi = query.get('wi');
    const ref = kind === 'work-items' && id ? workRef(id) : id;
    if ((id && !(kind === 'tasks' ? matches(id, taskId) : ref)) || (single && !id && !validWorkItem(wi))) {
      throw refused(400, '工单或任务 ID 无效。');
    }
    const selection = kind === 'transcript' ? transcriptSelection(query) : {};
    const workspace = workspaceParam(query.get('workspace'));
    const profile = query.get('profile');
    const project = query.get('project');
    if ((profile !== null && !isProfile(profile)) || (project !== null && !isProject(project))) throw refused(400, 'AIHub 或项目名称无效。');

    if (single) {
      if (profile === null) throw refused(400, '请指定 AIHub。');
      const cell = await cellOrDeleted(() => cellFor(ctx, profile, workspace, verify),
        kind === 'work-items' && id && workspace === undefined
          ? () => probeDeletedWorkItem(source.show, at({ profile, cwd }), ref as string, verify, hasCell) : undefined);
      if (kind === 'transcript') return transcript(ctx, cell, wi!, selection, verify);
      if (kind === 'override') return dispatchView(ctx, cell, wi!, verify);
      if (kind === 'watch') return watchRead(ctx, cell, wi!, verify);
      if (kind === 'tasks') {
        const result = await source.task(at(cell), id!);
        verify();
        if (declined(result) && result.code === 'DAEMON-404') throw failure(404, '未找到此任务。');
        const value = decoded(result);
        if (!value || value.id !== id) throw failure(503, taskUnavailable);
        const owner = record(value.spec)?.project;
        if (!isProject(owner) || !cell.projects.includes(owner)) throw failure(403, '任务所属项目不属于此工作空间。');
        const task = taskRow(value, cell);
        if (!task) throw failure(503, taskUnavailable);
        const content = cappedText(value.report, bodyCap);
        return { task: { ...task, ...(content ? { content } : {}) } };
      } else {
        const { item, value, unavailable, foreign, deleted } = await findWork(ctx, cell, ref as string, verify, true);
        if (deleted) throw projectDeletedFailure();
        if (foreign) throw failure(403, workOutOfScope);
        if (!item) throw failure(unavailable ? 503 : 404, unavailable ? workUnavailable : workMissing);
        const content = cappedText(value?.content, bodyCap);
        const comments = workComments(value?.comments);
        const thread = (value?.thread as api.ThreadComment[] | undefined)?.map(threadComment);
        const read = await source.notes(at(cell), item.id);
        verify();
        const listed = decoded(read);
        const notes = workNotes(listed?.notes);
        const reason = listed ? undefined : pfMessage(read);
        const noteFields = listed ? (notes ? { notes } : {}) : { notesError: reason ? `${notesUnavailable}：${reason}。` : `${notesUnavailable}。` };
        const { blockers: _blockers, waitsOnOwner: _waits, ...shown } = item;
        const stopped = item.status === wistatus.StatusParked ? lastStop((value?.attrs as Data | undefined)?.events) : undefined;
        const [{ facts }, lanes] = await Promise.all([localFacts(ctx, cell), readHostLaneNames(source.listLanes)]);
        const { status: displayStatus, reason: displayReason } = deriveWorkItemState(cardFactsFor(item, facts, lanes));
        return { item: { ...shown, ...heldStep(item.id, item.project, facts), ...(content !== undefined ? { content } : {}), ...(comments ? { comments } : {}), ...(thread ? { thread } : {}),
          ...(value?.jira ? { jira: value.jira } : {}), ...noteFields,
          ...(stopped ? { stopped } : {}),
          displayStatus, ...(displayReason ? { displayReason } : {}) } };
      }
    }

    const pairs = await scopePairs(scope, workspace);
    verify();
    if (!pairs?.length) {
      if (kind === 'cards') {
        if (pairs) return { cards: null, unconfigured: true, failures: [] };
        return { cards: null, error: scopeUnavailable, failures: [] };
      }
      const empty = { [kind === 'tasks' ? 'tasks' : 'items']: [] };
      return { ...empty, pairs: pairs ?? [], unavailable: pairs ? noPairs : scopeUnavailable, ...(pairs ? { unconfigured: true } : {}) };
    }
    const selected = pairs.filter(pair => (profile === null || pair.profile === profile) && (project === null || pair.project === project));
    if (!selected.length) throw failure(403, project === null ? cellOutOfScope : pairOutOfScope);
    const cells = cellsOf(selected);
    if (kind === 'cards') {
      const key = distinctPairs(selected).map(pair => `${pair.profile}\n${pair.project}\n${pair.cwd}`).sort().join('|');
      const body = await sharedCards(key, () => cards(ctx, selected, verify));
      verify();
      return body;
    }
    const body = kind === 'tasks' ? await tasks(ctx, cells, verify) : await listing(ctx, selected, view, cursor, verify);
    verify();
    return { ...body, pairs };
  }

  return async (_, input, signal) => {
    if ('query' in input) return reading.run(signal, () => read(input));
    try { return await handleWrite(ctx, input.kind, input.body, input.verify, 'id' in input ? input.id : undefined); } catch (error) {
      if (!(error instanceof PfError)) throw error;
      const extra = JSON.parse(error.extra?.text ?? '{}');
      if (extra.outcome !== undefined) throw error;
      throw failure(error.httpStatus, error.detail, { ...extra, ok: false, outcome: 'refused' });
    }
  };
}
