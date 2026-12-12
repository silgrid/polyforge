// ops.ts — the business of queue, cancel, recall, remember and memory
// (polyforge#286 dev.29 C2; Go: internal/polyforge/cli/verbs_aihub.go
// :1006-1924, stepctx.go searchMemories/readMemory). Each op runs against an
// OpContext — the CLI's (through the station socket) or the station's own
// (F1 calls queue, recall and memoryShow directly) — and answers the
// server's body raw, so --json hands it through byte for byte. The pure
// checks (queueFilter, recallCheck, rememberCheck) are what the verbs run
// before any request; the ops run them again for a direct caller.

import type { Plan } from '../../../../workspace/src/index.ts';
import { type AihubClient, type WorkItemFilter } from '@polyforge/hub';
import { pathEscape, GoValues, goQuote, trimSpace } from '@polyforge/pf-core/gostd';
import { cli, decode, ERROR_CODES, go, type GoType } from '../../../../contract/index.ts';
import { asPfError, PfError, WrappedError } from '@polyforge/kernel';
import type { Op, OpContext, RawJSON } from '../../../../../apps/pf/src/kernel/op.ts';
import { itemList } from '../../../../../apps/pf/src/render/index.ts';
import { callEngine } from '../../../../../apps/pf/src/transport/index.ts';
import { laneResolver, type FactsReader } from '../../../../../apps/pf/src/shared/lanes.ts';
import { recallTypeFilter } from '../../../../../apps/pf/src/shared/memory.ts';
import { markNeedsInteraction, type WIView } from '../../../../../apps/pf/src/verbs/queue/render.ts';

const bytes = (raw: Uint8Array | null): string => (raw ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8') : '');

// ---------------------------------------------------------------------------
// queue
// ---------------------------------------------------------------------------

/** queue's input: its flags. */
export interface QueueInput {
  /** the project ("" = every project of the routed Cell's mapping, merged — the CLI's mode) */
  project?: string;
  /**
   * every project the Cell's AIHub key may read, in one query naming no
   * project (AIHub narrows it to the key); exclusive with project and ready
   */
  readable?: boolean;
  /** the ready queue instead of the list */
  ready?: boolean;
  /** the summary rows (no content, attrs, labels or comments) */
  summary?: boolean;
  status?: string;
  /** the source filter: human, ai, butler, schedule or schedule:<name> (older rows) */
  source?: string;
  /** the lane (bundle) filter */
  bundle?: string;
  /** attr filters, each <path>=<value> (split at the first "=") */
  attrs?: readonly string[];
  /** the page size, 1..200; undefined = not given (the server's default cap) */
  limit?: number;
  /** continue after this cursor (a previous page's next_cursor; needs a project or readable) */
  after?: string;
  /**
   * only the caller's own work items (polyforge#286 dev.31; undefined = all): any, reported, assigned or ran —
   * AIHub's ?mine=, which the answer must echo (MINE_VALUES)
   */
  mine?: string;
}

/**
 * The values of --mine, AIHub's own filter by the key's user: reported (I filed it), assigned (assigned to me; a
 * claim assigns the claiming machine's operator), ran (its session is on a machine I operate), any (one of them).
 */
export const MINE_VALUES: readonly string[] = ['any', 'reported', 'assigned', 'ran'];

/** queueFilter: queue's local checks, in Go's order (nothing is sent on a refusal), and the aihub list filter they leave. */
export function queueFilter(input: QueueInput): WorkItemFilter {
  const ready = input.ready === true;
  const readable = input.readable === true;
  // the mode comes first: --readable names no project and lists, so --project and --ready contradict it
  if (readable && (input.project ?? '') !== '') throw new Error('queue: --readable cannot be combined with --project (it reads every project the key may read)');
  if (readable && ready) throw new Error('queue: --readable cannot be combined with --ready (the ready queue is one project\'s)');
  if (input.limit !== undefined) {
    // the combination restriction is structural, so it is reported ahead of the value range
    if (ready) throw new Error('queue: --limit cannot be combined with --ready (it caps the default list mode only)');
    if (input.limit < 1 || input.limit > 200) throw new Error('queue: --limit must be 1..200');
  }
  const filter: WorkItemFilter = { status: input.status ?? '', source: input.source ?? '', bundle: input.bundle ?? '', limit: input.limit ?? 0, attrs: [] };
  for (const a of input.attrs ?? []) {
    const eq = a.indexOf('=');
    if (eq <= 0) throw new Error(`queue: --attr ${goQuote(a)} is not <path>=<value>`);
    filter.attrs!.push(a.slice(0, eq) + ':' + a.slice(eq + 1));
  }
  if (ready && (filter.bundle !== '' || filter.attrs!.length > 0)) {
    throw new Error('queue: --bundle/--attr cannot be combined with --ready (they filter the default list mode only)');
  }
  if (input.summary === true && ready) throw new Error('queue: --summary cannot be combined with --ready (it summarizes the default list mode only)');
  if (input.mine !== undefined) {
    if (ready) throw new Error('queue: --mine cannot be combined with --ready (it filters the default list mode only)');
    if (!MINE_VALUES.includes(input.mine)) throw new Error(`queue: --mine must be any, reported, assigned or ran (got ${goQuote(input.mine)})`);
  }
  filter.mine = input.mine ?? '';
  filter.after = input.after ?? '';
  if (filter.after !== '') {
    if (ready) throw new Error('queue: --after cannot be combined with --ready (the ready queue does not page)');
    // the --readable list is one query, so its cursor continues it
    if ((input.project ?? '') === '' && !readable) throw new Error('queue: --after needs --project (a cursor continues one project\'s list)');
  }
  return filter;
}

/**
 * queueSummaries: the summary list a filter selects. An AIHub that predates
 * GET /work-items/summary answers CORE-404 for it: the verb fails naming
 * that cause, never reading the full list instead (the `queue --summary:`
 * prefix is matched by the workstation; keep it). Version-mismatch
 * transition code: delete the rewrite once the PUBLIC AIHub runs v0.3.0 or
 * later (Go verbs_aihub.go:1284-1293).
 */
async function queueSummaries(hub: AihubClient, filter: WorkItemFilter): Promise<RawJSON | null> {
  try {
    return await hub.listWorkItemSummariesRaw(filter);
  } catch (e) {
    const ae = asPfError(e);
    if (ae !== null && ae.code === ERROR_CODES.ErrCoreNotFound) {
      throw new PfError(ae.code, `queue --summary: this AIHub has no work-item summary list (GET /api/v1/work-items/summary answered ${goQuote(ae.detail)}: the AIHub predates it) — upgrade the AIHub, or run pf queue without --summary`);
    }
    throw e;
  }
}

/**
 * One project's read — or, with project "", the read of every project the key may read: its ready queue, summary page
 * or list page. With mine the answer must echo it: an AIHub that predates the filter ignores ?mine= and answers the
 * whole list without the echo, which is refused, never shown as the caller's own (the `queue --mine:` prefix is
 * matched by the workstation; keep it).
 */
async function readProject(hub: AihubClient, project: string, ready: boolean, summary: boolean, filter: WorkItemFilter): Promise<RawJSON | null> {
  const f = { ...filter, project };
  if (ready) return hub.readyQueueRaw(project);
  const raw = summary ? await queueSummaries(hub, f) : await hub.listWorkItemsFilteredRaw(f);
  const mine = filter.mine ?? '';
  if (mine !== '' && mineEcho(raw) !== mine) {
    throw new Error(`queue --mine: this AIHub does not filter the list by owner (its answer does not echo mine=${mine}: the AIHub predates the filter) — upgrade the AIHub, or list without --mine`);
  }
  return raw;
}

const PageCursor: GoType<{ next_cursor?: string | null }> = go.struct('cli.pageCursor', () => [go.field('next_cursor', go.ptr(go.string))]);
const MineEcho: GoType<{ mine?: string }> = go.struct('cli.mineEcho', () => [go.field('mine', go.string)]);

/** The mine a list answer echoes: undefined when the answer is not an object carrying one. */
function mineEcho(raw: Uint8Array | null): string | undefined {
  try {
    return decode(MineEcho, bytes(raw))?.mine || undefined;
  } catch {
    return undefined;
  }
}

/** The next_cursor of a list answer: undefined when the answer is not an object carrying one (Go: a nil *string). */
export function pageCursor(raw: Uint8Array | null): string | undefined {
  try {
    return decode(PageCursor, bytes(raw))?.next_cursor ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * queue: one project's list page, ready queue or summary page — or, with
 * readable, the list or summary page of every project the key may read,
 * one query naming no project (AIHub narrows it to the key) — the
 * server's body as is (the --json face; marks and the merged modes are the
 * CLI's). With after the answer must carry next_cursor — an AIHub that
 * predates paging answers the first page again, which is refused, never
 * shown as the page after the cursor (the `queue --after:` prefix is
 * matched by the workstation; keep it).
 */
export const queue: Op<QueueInput, RawJSON | null> = async (ctx, input) => {
  const filter = queueFilter(input);
  const project = input.project ?? '';
  if (project === '' && input.readable !== true) {
    throw new Error('queue: the op reads one project (--project) or every readable one (--readable); the merged list over a Cell\'s mapping is the CLI\'s');
  }
  const raw = await readProject(ctx.hub, project, input.ready === true, input.summary === true, filter);
  if (filter.after !== '' && pageCursor(raw) === undefined) {
    throw new Error('queue --after: this AIHub does not page the work-item list (its answer carries no next_cursor: it predates paging) — upgrade the AIHub, or list without --after');
  }
  return raw;
};

const ProjectStatus: GoType<{ status?: string }> = go.struct('cli.projectStatus', () => [go.field('status', go.string)]);
const WIList = itemList(cli.WIView);

/**
 * queueItems: the merged list of every project of the mapping m through
 * ctx's Cell, in mapping order, each project's rows in the server's order;
 * a deactivated project is skipped (one project read decides; a failed
 * read falls through to the list query). The rows come back marked for
 * interaction through m (one facts read). A project's failure fails the
 * whole read naming it.
 */
export async function queueItems(ctx: OpContext, m: Plan, input: QueueInput, facts: FactsReader): Promise<WIView[]> {
  const filter = queueFilter(input);
  const items: WIView[] = [];
  for (const p of m.projects()) {
    let deactivated = false;
    try {
      deactivated = decode(ProjectStatus, bytes(await ctx.hub.getProject(p)))?.status === 'deactivated';
    } catch {
      deactivated = false;
    }
    if (deactivated) continue;
    let raw: RawJSON | null;
    try {
      raw = await readProject(ctx.hub, p, input.ready === true, input.summary === true, filter);
    } catch (e) {
      throw new WrappedError(`queue: project ${p}: `, e);
    }
    let l;
    try {
      l = decode(WIList, bytes(raw));
    } catch (e) {
      throw new WrappedError(`queue: project ${p}: `, e);
    }
    items.push(...(l?.items ?? []));
  }
  markNeedsInteraction(items, laneResolver(await facts(), m));
  return items;
}

// ---------------------------------------------------------------------------
// cancel
// ---------------------------------------------------------------------------

/** cancel: terminate a non-active work item; the server's body. */
export const cancel: Op<{ id: string }, RawJSON | null> = (ctx, input) => ctx.hub.cancelWorkItem(input.id);

// ---------------------------------------------------------------------------
// recall
// ---------------------------------------------------------------------------

/** recall's input: its flags. */
export interface RecallInput {
  project: string;
  /** the query ("" or blank = browse mode) */
  q?: string;
  /** ranked any-term match */
  any?: boolean;
  /** the --type form: exact, a trailing .* prefix, or * */
  type?: string;
  /** comma-separated tags */
  tags?: string;
  /** results / browse page size, 1..200 (default 20) */
  limit?: number;
  after?: string;
  sort?: string;
  /** session | step */
  writerKind?: string;
}

/** The checked recall: what goes on the wire. */
export interface RecallQuery {
  browse: boolean;
  limit: number;
  memType: string;
}

/**
 * recallCheck: recall's local checks, in Go's order (nothing is sent on a
 * refusal); task = the call runs inside a task agent (whose memory face
 * at the station is search-only).
 */
export function recallCheck(input: RecallInput, task: boolean): RecallQuery {
  const browse = trimSpace(input.q ?? '') === '';
  const after = input.after ?? '';
  const sort = input.sort ?? '';
  const writerKind = input.writerKind ?? '';
  if (writerKind !== '' && writerKind !== 'session' && writerKind !== 'step') {
    throw new Error(`recall: --writer-kind must be session or step (got ${goQuote(writerKind)})`);
  }
  if (browse && input.any === true) {
    throw new Error('recall: --any ranks a keyword search and needs a query; browse mode (no query, the human direct-aihub path) lists by --sort instead');
  }
  if (task) {
    if (browse) throw new Error('recall: a query is required inside a task — browse mode (no query, --after, --sort) is the human direct-aihub path; task agents search only');
    if (after !== '' || sort !== '') throw new Error('recall: --after and --sort are browse flags of the human direct-aihub path; a task agent searches only');
    if (writerKind !== '') throw new Error('recall: --writer-kind is a filter of the human direct-aihub path; a task agent searches only');
  }
  const limit = input.limit ?? 20;
  if (limit < 1 || limit > 200) throw new Error('recall: --limit must be 1..200');
  return { browse, limit, memType: recallTypeFilter(input.type ?? '') };
}

/** recall's refusal without a project (the CLI names the unbound Cell's file instead when it routes to one). */
export const recallProjectRequired = (): Error =>
  new Error('recall: --project is required — there is no default project (polyforge#113); the routing skill derives it from the WI under discussion');

const WriterPage: GoType<{ items?: { id?: string; writer_kind?: string | null }[] | null }> = go.struct('cli.writerPage', () => [
  go.field('items', go.slice(go.struct('cli.writerItem', () => [go.field('id', go.string), go.field('writer_kind', go.ptr(go.string))]))),
]);

/**
 * checkWriterKindConsistency: a filtered recall's answer proven against
 * the requested --writer-kind (an aihub older than the filter ignores it):
 * the first item of another kind, or of none, refuses with nothing shown;
 * an empty page passes.
 */
export function checkWriterKindConsistency(raw: Uint8Array | null, want: string): void {
  let page;
  try {
    page = decode(WriterPage, bytes(raw));
  } catch (e) {
    throw new WrappedError("recall: the server's answer is not a memory page: ", e);
  }
  for (const it of page?.items ?? []) {
    if (it.writer_kind !== null && it.writer_kind !== undefined && it.writer_kind === want) continue;
    const id = it.id || '(no id)';
    throw new Error(`recall: the server did not apply the --writer-kind ${want} filter (memory ${id} is not a ${want} write): the aihub is older than the writer filter and ignored it — nothing was shown; drop --writer-kind or upgrade the aihub`);
  }
}

/** The station's memory face of a task agent (search-only). */
const taskMemories = '/task/memories';

/**
 * recall: search a project's memories (a keyword search, or browse mode
 * with no query); the server's page as is. A task agent searches through
 * the station's task memory face; anyone else through the Cell's AIHub.
 */
export const recall: Op<RecallInput, RawJSON | null> = async (ctx, input) => {
  const task = ctx.identity.task !== '';
  const { browse, limit, memType } = recallCheck(input, task);
  if (input.project === '') throw recallProjectRequired();
  const tags = (input.tags ?? '') !== '' ? input.tags!.split(',') : [];
  const match = input.any === true ? 'any' : '';
  const q = browse ? '' : (input.q ?? '');
  const writerKind = input.writerKind ?? '';
  let raw: RawJSON | null;
  if (!task) {
    // a keyword search forwards an explicitly given --after/--sort too: aihub answers the mixed shape with MEM-400 itself
    raw = await ctx.hub.searchMemories({ project: input.project, q, type: memType, tags, limit, match, sort: input.sort ?? '', after: input.after ?? '', writerKind });
  } else {
    const v = new GoValues().set('q', q).set('project', input.project).set('type', memType).set('tags', tags.join(',')).set('limit', String(limit)).set('match', match);
    raw = await callEngine(ctx.engine, 'GET', taskMemories + '/search', { query: v.encode() });
  }
  if (writerKind !== '') checkWriterKindConsistency(raw, writerKind);
  return raw;
};

// ---------------------------------------------------------------------------
// remember
// ---------------------------------------------------------------------------

/** remember's input: its flags and the content. */
export interface RememberInput {
  project: string;
  type: string;
  content: string;
  title?: string;
  /** admin | private | project | team | public (default project) */
  visibility?: string;
  /** comma-separated tags */
  tags?: string;
  /** the attributing work item (id or <project>#<seq>) */
  workItem?: string;
  /** comma-separated related memory ids (mem_…) */
  related?: string;
  idempotencyKey?: string;
}

/** remember's refusal without a project. */
export const rememberProjectRequired = (): Error => new Error('remember: --project is required — there is no default project (polyforge#113)');

/** rememberCheck: --type required, then the --related ids (both before any request). */
export function rememberCheck(input: Pick<RememberInput, 'type' | 'related'>): string[] {
  if (trimSpace(input.type) === '') throw new Error('remember: --type is required (e.g. experience.debug)');
  return relatedMemoryIDs(input.related ?? '');
}

/** relatedMemoryIDs: --related split ("" = none); every element must be a memory id (mem_…) with no whitespace anywhere. */
export function relatedMemoryIDs(list: string): string[] {
  if (list === '') return [];
  const ids = list.split(',');
  for (const id of ids) {
    if (!id.startsWith('mem_') || id === 'mem_' || /[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/.test(id)) {
      throw new Error(`remember: --related takes comma-separated memory ids (mem_…); got ${goQuote(id)}`);
    }
  }
  return ids;
}

/** remember: store one memory (POST /api/v1/memories); the server's body. */
export const remember: Op<RememberInput, RawJSON | null> = async (ctx, input) => {
  const related = rememberCheck(input);
  if (input.project === '') throw rememberProjectRequired();
  if (trimSpace(input.content) === '') throw new Error('remember: content is required');
  const body: Record<string, unknown> = { project: input.project, type: input.type, content: input.content, visibility: input.visibility ?? 'project' };
  if ((input.title ?? '') !== '') body.title = input.title;
  if ((input.tags ?? '') !== '') body.tags = input.tags!.split(',');
  if ((input.workItem ?? '') !== '') body.work_item_id = input.workItem;
  if (related.length > 0) body.related = related;
  if ((input.idempotencyKey ?? '') !== '') body.idempotency_key = input.idempotencyKey;
  return ctx.hub.doRaw('POST', '/api/v1/memories', body);
};

// ---------------------------------------------------------------------------
// memory show / redact
// ---------------------------------------------------------------------------

const TaskMemory: GoType<{ meta?: unknown; content?: string }> = go.struct('cli.taskMemory', () => [go.field('meta', go.raw), go.field('content', go.string)]);

/**
 * readMemory: one memory by id — a task agent through the station's task
 * memory face, anyone else from the Cell's AIHub (metadata, then the body
 * from ?format=content: two requests).
 */
export async function readMemory(ctx: OpContext, id: string): Promise<{ meta: RawJSON | null; body: Buffer }> {
  if (ctx.identity.task === '') {
    const meta = await ctx.hub.getMemory(id);
    const body = await ctx.hub.getMemoryContent(id);
    return { meta, body };
  }
  const raw = await callEngine(ctx.engine, 'GET', taskMemories + '/' + pathEscape(id));
  let doc;
  try {
    doc = decode(TaskMemory, bytes(raw));
  } catch {
    doc = undefined;
  }
  const metaText = doc?.meta && typeof doc.meta === 'object' && 'text' in doc.meta ? String((doc.meta as { text: unknown }).text) : '';
  if (doc === undefined || metaText.length === 0) throw new Error('memory show: the daemon\'s answer is unreadable');
  return { meta: Buffer.from(metaText, 'utf8'), body: Buffer.from(doc.content ?? '', 'utf8') };
}

/** memory redact inside a task agent: DAEMON-403 (a task reads memories only). */
export function redactRefusal(taskID: string): PfError {
  return new PfError(ERROR_CODES.ErrDaemonForbidden, `pf memory redact refused inside a task agent: a task reads memories (\`pf recall\`, \`pf memory show\`) only; redaction is a human session's write (PF_TASK_ID=${taskID} is set — unset it if this is not a task)`);
}

/** memoryRedact: soft-delete one memory by id (author or admin; irreversible); the server's body. */
export const memoryRedact: Op<{ id: string }, RawJSON | null> = async (ctx, input) => {
  if (ctx.identity.task !== '') throw redactRefusal(ctx.env.PF_TASK_ID ?? '');
  return ctx.hub.doRaw('POST', '/api/v1/memories/' + pathEscape(input.id) + '/redact');
};
