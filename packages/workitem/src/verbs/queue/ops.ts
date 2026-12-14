import { type AihubClient, type WorkItemFilter } from '@polyforge/hub';
import { cli, decode, encodeDocument, ERROR_CODES, parseOrdered } from '@polyforge/contract/host';
import { asPfError, diagnosticString, PfError, WrappedError } from '@polyforge/kernel';
import { answerStrings, pageItems } from '@polyforge/contract/host';
import type { Op, WorkContext } from '../context.ts';

type RawJSON = Buffer;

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
    if (eq <= 0) throw new Error(`queue: --attr ${diagnosticString(a)} is not <path>=<value>`);
    filter.attrs!.push(a.slice(0, eq) + ':' + a.slice(eq + 1));
  }
  if (ready && (filter.bundle !== '' || filter.attrs!.length > 0)) {
    throw new Error('queue: --bundle/--attr cannot be combined with --ready (they filter the default list mode only)');
  }
  if (input.summary === true && ready) throw new Error('queue: --summary cannot be combined with --ready (it summarizes the default list mode only)');
  if (input.mine !== undefined) {
    if (ready) throw new Error('queue: --mine cannot be combined with --ready (it filters the default list mode only)');
    if (!MINE_VALUES.includes(input.mine)) throw new Error(`queue: --mine must be any, reported, assigned or ran (got ${diagnosticString(input.mine)})`);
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
      throw new PfError(ae.code, `queue --summary: this AIHub has no work-item summary list (GET /api/v1/work-items/summary answered ${diagnosticString(ae.detail)}: the AIHub predates it) — upgrade the AIHub, or run pf queue without --summary`);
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

/** The mine a list answer echoes: undefined when the answer is not an object carrying one. */
function mineEcho(raw: Uint8Array | null): string | undefined {
  try {
    return answerStrings(parseOrdered(bytes(raw)), ['mine'], 'mineEcho').mine || undefined;
  } catch {
    return undefined;
  }
}

/** The next_cursor of a list answer: undefined when the answer is not an object carrying one (Go: a nil *string). */
export function pageCursor(raw: Uint8Array | null): string | undefined {
  try {
    return answerStrings(parseOrdered(bytes(raw)), ['next_cursor'], 'pageCursor', 'next_cursor').next_cursor;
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

/** Preserve mapping order, omitting a project only on a positive deactivation read. */
export async function mappedItems(ctx: WorkContext, m: { projects(): string[] }, input: QueueInput): Promise<cli.WIView[]> {
  const filter = queueFilter(input);
  const items: cli.WIView[] = [];
  for (const p of m.projects()) {
    let deactivated = false;
    try {
      const project = parseOrdered(bytes(await ctx.hub.getProject(p)));
      deactivated = answerStrings(project, ['status'], 'projectStatus').status === 'deactivated';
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
    try {
      items.push(...pageItems(parseOrdered(bytes(raw)), 'itemList', row => decode(cli.WIView, encodeDocument(row))));
    } catch (e) {
      throw new WrappedError(`queue: project ${p}: `, e);
    }
  }
  return items;
}

// ---------------------------------------------------------------------------
// cancel
// ---------------------------------------------------------------------------

/** cancel: terminate a non-active work item; the server's body. */
export const cancel: Op<{ id: string }, RawJSON | null> = (ctx, input) => ctx.hub.cancelWorkItem(input.id);
