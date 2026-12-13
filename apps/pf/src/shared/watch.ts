import { socket } from '@polyforge/contract';
import { decode, protocol, trimSpace } from '@polyforge/contract/host';
import { WrappedError } from '@polyforge/kernel';
import { watchQuery } from '../transport/index.ts';
import type { Op, OpContext, RawJSON } from '../kernel/op.ts';

/** protocol.TranscriptKindToolCall */
const TranscriptKindToolCall = 'tool_call';

// ---- ops -------------------------------------------------------------------

/** watchOnce's input: the work item (id or <project>#<seq>) and the event cursor (0 = from the start). */
export interface WatchOnceInput {
  wi: string;
  after: number | bigint;
}

/** One work item's authoritative state plus the events after the cursor (GET /jobs/{wi}/watch). */
export const watchOnce: Op<WatchOnceInput, protocol.WatchSnapshot> = async (ctx, input) => {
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
export const watchTranscript: Op<TranscriptQuery, RawJSON> = async (ctx, q) => {
  const v: Record<string, string> = {};
  if ((q.step ?? '') !== '') v.step = q.step!;
  for (const [key, n] of [['round', q.round], ['spawn', q.spawn], ['after', q.after], ['limit', q.limit], ['max_chars', q.maxChars]] as const) {
    if (n !== undefined && BigInt(n) !== 0n) v[key] = String(n);
  }
  return ctx.station(socket.getJobsTranscript, { params: { wi: q.wi }, query: watchQuery(v), signal: ctx.signal });
};

/** One capsule artifacts/<relpath> file through the station's chain (local holder or signed remote relay): the answer as is. */
export const watchArtifact: Op<{ wi: string; path: string }, RawJSON> = async (ctx, input) =>
  ctx.station(socket.getJobsArtifact, { params: { wi: input.wi }, query: watchQuery({ path: input.path }), signal: ctx.signal });
/** One rendered entry's text bound (code points). */
const transcriptLineMax = 160;

const same = (a: number | bigint | undefined, b: number | bigint | undefined): boolean => BigInt(a ?? 0) === BigInt(b ?? 0);

/**
 * renderTranscript: the selection, then one line per entry — seq, time,
 * role/kind, the tool, the first line of its text or input — and the
 * cursor of the next page.
 */
export function renderTranscript(wi: string, ans: protocol.TranscriptAnswer): string {
  const name = (ans.slug ?? '') !== '' ? ans.slug! : (ans.work_item ?? '');
  const dispatches = ans.dispatches ?? [];
  if (dispatches.length === 0) return `transcript: ${name} — no step has run in its capsule on this machine\n`;
  const sel = ans.selection ?? ({ spawns: null } as protocol.TranscriptSelection);
  const spawns = (sel.spawns ?? []).map((n) => {
    let label = `#${n}`;
    for (const d of dispatches) {
      if (same(d.spawn, n) && d.running) label += ' (running)';
      if (same(d.spawn, n) && d.missing) label += ' (no transcript)';
    }
    return label;
  });
  const round = BigInt(sel.round ?? 0) > 0n ? String(sel.round) : '-';
  let b = `transcript: ${name} — step ${sel.step ?? ''}, round ${round}, dispatch ${spawns.join(', ')}; entries ${ans.total ?? 0}\n`;
  for (const e of ans.entries ?? []) {
    let kind = `${e.role ?? ''}/${e.kind ?? ''}`;
    if ((e.tool ?? '') !== '') kind += ' ' + e.tool;
    if (e.is_error) kind += ' (error)';
    let body = trimSpace((e.kind === TranscriptKindToolCall ? e.input : e.text) ?? '');
    const nl = body.indexOf('\n');
    if (nl >= 0) body = body.slice(0, nl) + ' …';
    const r = [...body];
    if (r.length > transcriptLineMax) body = r.slice(0, transcriptLineMax).join('') + '…';
    else if (e.truncated && !body.endsWith('…')) body += '…';
    b += `${String(e.seq ?? 0).padStart(5)} ${e.at ?? ''} ${kind}: ${body}\n`;
  }
  if (ans.more) {
    let pick = `--spawn ${sel.spawn ?? 0}`;
    if (same(sel.spawn, 0)) {
      pick = '--step ' + (sel.step ?? '');
      if (BigInt(sel.round ?? 0) > 0n) pick += ` --round ${sel.round}`;
    }
    b += `more: pf watch '${wi}' --transcript ${pick} --after ${ans.next_after ?? 0}\n`;
  }
  return b;
}

export function previewSource(ctx: OpContext | null) {
  if (!ctx) return null;
  return {
    station: ctx.station.bind(ctx),
    snapshot: (wi: string) => watchOnce(ctx, { wi, after: 0 }),
    async chat(wi: string, step: string) {
      const raw = await watchTranscript(ctx, { wi, step, limit: 200 });
      const answer = decode(protocol.TranscriptAnswer, raw.toString('utf8')) ?? ({} as protocol.TranscriptAnswer);
      return renderTranscript(wi, answer);
    },
  };
}
