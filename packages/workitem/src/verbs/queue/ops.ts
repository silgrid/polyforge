import { type AihubClient, type WorkItemFilter } from '@polyforge/hub';
import { answerStrings, cli, decode, go } from '@polyforge/contract/host';
import { diagnosticString, WrappedError } from '@polyforge/kernel';
import type { Op, WorkContext } from '../context.ts';

type RawJSON = Buffer;

const bytes = (raw: Uint8Array | null): string => (raw ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8') : '');

export interface QueueInput {
  project?: string;
  readable?: boolean;
  ready?: boolean;
  summary?: boolean;
  status?: string;
  source?: string;
  bundle?: string;
  attrs?: readonly string[];
  limit?: number;
  after?: string;
  mine?: string;
}

export const MINE_VALUES: readonly string[] = ['any', 'reported', 'assigned', 'ran'];

export function queueFilter(input: QueueInput): WorkItemFilter {
  const ready = input.ready === true;
  const readable = input.readable === true;
  if (readable && (input.project ?? '') !== '') throw new Error('queue: --readable cannot be combined with --project (it reads every project the key may read)');
  if (readable && ready) throw new Error('queue: --readable cannot be combined with --ready (the ready queue is one project\'s)');
  if (input.limit !== undefined) {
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
    if ((input.project ?? '') === '' && !readable) throw new Error('queue: --after needs --project (a cursor continues one project\'s list)');
  }
  return filter;
}

async function readProject(hub: AihubClient, project: string, ready: boolean, summary: boolean, filter: WorkItemFilter): Promise<RawJSON | null> {
  const f = { ...filter, project };
  if (ready) return hub.readyQueueRaw(project);
  return summary ? hub.listWorkItemSummariesRaw(f) : hub.listWorkItemsFilteredRaw(f);
}

export function pageCursor(raw: Uint8Array | null): string | undefined {
  try {
    return answerStrings(JSON.parse(bytes(raw)), ['next_cursor'], 'pageCursor').next_cursor;
  } catch {
    return undefined;
  }
}

export const queue: Op<QueueInput, RawJSON | null> = async (ctx, input) => {
  const filter = queueFilter(input);
  const project = input.project ?? '';
  if (project === '' && input.readable !== true) {
    throw new Error('queue: the op reads one project (--project) or every readable one (--readable); the merged list over a Cell\'s mapping is the CLI\'s');
  }
  return readProject(ctx.hub, project, input.ready === true, input.summary === true, filter);
};

const ItemList = go.struct<{ items?: cli.WIView[] | null }>('itemList', () => [go.field('items', go.slice(cli.WIView))]);

export async function mappedItems(ctx: WorkContext, m: { projects(): string[] }, input: QueueInput): Promise<cli.WIView[]> {
  const filter = queueFilter(input);
  const items: cli.WIView[] = [];
  for (const p of m.projects()) {
    let deactivated = false;
    try {
      const project: unknown = JSON.parse(bytes(await ctx.hub.getProject(p)));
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
      items.push(...decode(ItemList, bytes(raw))?.items ?? []);
    } catch (e) {
      throw new WrappedError(`queue: project ${p}: `, e);
    }
  }
  return items;
}
