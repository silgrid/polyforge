// watch — the work-item watch ops `pf watch` and its callers share
// (polyforge#286 dev.29 C6): the authoritative state of one work item
// (watchOnce), a page of its transcript and one artifact file
// (watchTranscript, watchArtifact). The CLI and the station call them with
// their own context; the human rendering stays with the CLI.

import { socket } from '@polyforge/contract';
import { decode, protocol } from '@polyforge/contract/host';
import { query } from '@polyforge/hub';
import { WrappedError } from '@polyforge/kernel';
import type { CallInput, Operation } from '@polyforge/contract';

type RawJSON = Buffer;

/** What the watch ops run against: the routed Cell's station face, and the caller's end when it has one (pf's OpContext). */
export interface WatchSource {
  station(operation: Operation, input?: CallInput): Promise<Buffer>;
  signal?: AbortSignal;
}

/** One of the watch ops: it runs against the routed Cell's station face. */
type WatchOp<I, R> = (ctx: WatchSource, input: I) => Promise<R>;

// The socket calls' query string: the hub client's own encoder over a record of fields.
const watchQuery = (fields: Record<string, string>): string => query(new URLSearchParams(fields));

/** watchOnce's input: the work item (id or <project>#<seq>) and the event cursor (0 = from the start). */
export interface WatchOnceInput {
  wi: string;
  after: number | bigint;
}

/** One work item's authoritative state plus the events after the cursor (GET /jobs/{wi}/watch). */
export const watchOnce: WatchOp<WatchOnceInput, protocol.WatchSnapshot> = async (ctx, input) => {
  const raw = await ctx.station(socket.getJobsWatch, { params: { wi: input.wi }, query: `after=${input.after}`, signal: ctx.signal });
  try {
    return decode(protocol.WatchSnapshot, raw.toString('utf8')) ?? ({} as protocol.WatchSnapshot);
  } catch (e) {
    throw new WrappedError('decode the watch snapshot: ', e);
  }
};

/** A transcript page's selection (GET /jobs/{wi}/transcript): zero values are not sent (the station's defaults). */
export interface TranscriptQuery {
  wi: string;
  step?: string;
  round?: number | bigint;
  spawn?: number | bigint;
  after?: number | bigint;
  limit?: number;
  maxChars?: number;
}

/** Leave the response bytes intact for JSON output. */
export const watchTranscript: WatchOp<TranscriptQuery, RawJSON> = async (ctx, q) => {
  const v: Record<string, string> = {};
  if ((q.step ?? '') !== '') v.step = q.step!;
  for (const [key, n] of [['round', q.round], ['spawn', q.spawn], ['after', q.after], ['limit', q.limit], ['max_chars', q.maxChars]] as const) {
    if (n !== undefined && BigInt(n) !== 0n) v[key] = String(n);
  }
  return ctx.station(socket.getJobsTranscript, { params: { wi: q.wi }, query: watchQuery(v), signal: ctx.signal });
};

/** One capsule artifacts/<relpath> file through the station's chain (local holder or signed remote relay): the answer as is. */
export const watchArtifact: WatchOp<{ wi: string; path: string }, RawJSON> = async (ctx, input) =>
  ctx.station(socket.getJobsArtifact, { params: { wi: input.wi }, query: watchQuery({ path: input.path }), signal: ctx.signal });
