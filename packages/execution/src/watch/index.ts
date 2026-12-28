import { socket } from '@polyforge/contract';
import { decode, protocol } from '@polyforge/contract/host';
import { query } from '@polyforge/hub';
import { WrappedError } from '@polyforge/kernel';
import type { CallInput, Operation } from '@polyforge/contract';

type RawJSON = Buffer;

export interface WatchSource {
  station(operation: Operation, input?: CallInput): Promise<Buffer>;
  signal?: AbortSignal;
}

type WatchOp<I, R> = (ctx: WatchSource, input: I) => Promise<R>;

const watchQuery = (fields: Record<string, string>): string => query(new URLSearchParams(fields));

/** wi: an id or <project>#<seq>; after: the event cursor (0 = from the start). */
export interface WatchOnceInput {
  wi: string;
  after: number | bigint;
}

export const watchOnce: WatchOp<WatchOnceInput, protocol.WatchSnapshot> = async (ctx, input) => {
  const raw = await ctx.station(socket.getJobsWatch, { params: { wi: input.wi }, query: `after=${input.after}`, signal: ctx.signal });
  try {
    return decode(protocol.WatchSnapshot, raw.toString('utf8')) ?? ({} as protocol.WatchSnapshot);
  } catch (e) {
    throw new WrappedError('decode the watch snapshot: ', e);
  }
};

/** Zero values are not sent: the station's defaults apply. */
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

/** Answered from the local holder or through a signed remote relay. */
export const watchArtifact: WatchOp<{ wi: string; path: string }, RawJSON> = async (ctx, input) =>
  ctx.station(socket.getJobsArtifact, { params: { wi: input.wi }, query: watchQuery({ path: input.path }), signal: ctx.signal });
