// verbs_watch.ts — `pf watch` (polyforge#286 dev.29 C6; Go:
// internal/polyforge/cli/verbs_watch.go and the watch routes of
// cli/daemon.go):
//
//	pf watch <wi> --once [--json]          one snapshot of a work item, then its run notes (not under --json)
//	pf watch <wi> --transcript [--json]    a step agent's conversation
//
// The decision feed (`watch decisions` / `watch dismiss`, --all) and the
// summarize lane's --demand are deleted (cut-list D1, D4); with them goes
// the refusal of the retired chat-watcher words (TS-SPLIT §9.1 C-2): a
// word there is read as a work item id like any other. `--once` and
// `--transcript --json` are the contract V and the watch skill share: the
// snapshot is Go's re-encoding of the decoded protocol.WatchSnapshot, the
// transcript page the station's answer verbatim.
//
// The ops (watchOnce, watchTranscript, watchArtifact) are what the station
// side calls directly (F1); the verb parses argv, calls them and renders.

import { pathEscape, queryEscape, GoValues, trimSpace } from '@polyforge/pf-core/gostd';
import { api, decode, ERROR_CODES, marshal, protocol } from '@polyforge/pf-core/contract';
import { PfError, WrappedError } from '@polyforge/pf-core/errors';
import type { Verb } from '../../kernel/command.ts';
import type { CliContext } from '../../kernel/context.ts';
import type { FlagSet } from '../../kernel/flag.ts';
import type { Op, RawJSON } from '../../kernel/op.ts';
import { out } from '../../render/index.ts';
import { callEngine } from '../../transport/index.ts';
import { fileNoteList } from '../file/note.ts';
import { formatNotes, formatOnce } from './render.ts';

/** protocol.TranscriptDefaultLimit … TranscriptMaxMaxChars (internal/common/protocol/transcript.go). */
export const TranscriptDefaultLimit = 200;
export const TranscriptMaxLimit = 1000;
export const TranscriptDefaultMaxChars = 4000;
export const TranscriptMaxMaxChars = 65536;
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
  const raw = await callEngine(ctx.engine, 'GET', `/jobs/${pathEscape(input.wi)}/watch`, { query: `after=${input.after}`, signal: ctx.signal });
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

/** One page of a step agent's conversation from the work item's capsule on this machine (polyforge#287): the station's answer as is. */
export const watchTranscript: Op<TranscriptQuery, RawJSON> = async (ctx, q) => {
  const v = new GoValues();
  if ((q.step ?? '') !== '') v.set('step', q.step!);
  for (const [key, n] of [['round', q.round], ['spawn', q.spawn], ['after', q.after], ['limit', q.limit], ['max_chars', q.maxChars]] as const) {
    if (n !== undefined && BigInt(n) !== 0n) v.set(key, String(n));
  }
  return callEngine(ctx.engine, 'GET', `/jobs/${pathEscape(q.wi)}/transcript`, { query: v.encode(), signal: ctx.signal });
};

/** One capsule artifacts/<relpath> file through the station's chain (local holder or signed remote relay): the answer as is. */
export const watchArtifact: Op<{ wi: string; path: string }, RawJSON> = async (ctx, input) =>
  callEngine(ctx.engine, 'GET', `/jobs/${pathEscape(input.wi)}/artifact`, { query: 'path=' + queryEscape(input.path), signal: ctx.signal });

// ---- the verb --------------------------------------------------------------

const boolFlag = (fs: FlagSet, name: string): boolean => fs.lookup(name)?.value.string() === 'true';
const stringFlag = (fs: FlagSet, name: string): string => fs.lookup(name)?.value.string() ?? '';
/** an int/int64 flag's exact value (the kernel's int flags hold Go's int64) */
const intFlag = (fs: FlagSet, name: string): bigint => BigInt(fs.lookup(name)?.value.string() ?? '0');

export const watch: Verb = {
  usage:
    'pf watch <wi> --once [--json] [--after N] [--events N] [--artifact <relpath>]\n' +
    '       pf watch <wi> --transcript [--step <id>] [--round N] [--spawn N] [--after N] [--limit N] [--max-chars N] [--json]\n' +
    "                                                      (a step agent's conversation, from the capsule on this machine)",
  setup(fs) {
    fs.bool('once', false, 'print one snapshot of <wi> and exit (status, step, ages, pending question, latest events, run notes)');
    fs.bool('json', false, 'machine-readable output for --once / --transcript');
    fs.int64('after', 0, '--once: only events with seq above this cursor; --transcript: only entries with seq above this cursor');
    fs.int('events', 8, '--once: how many latest events to show');
    fs.string('artifact', '', '--once: read a capsule artifacts/<relpath> file (local holder or signed remote relay)');
    fs.bool('transcript', false, "read a step agent's conversation (messages, tool calls and results) from the work item's capsule on this machine");
    fs.string('step', '', "--transcript: the step (default: the latest dispatch's)");
    fs.int64('round', 0, "--transcript: the step's round (default: its latest)");
    fs.int64('spawn', 0, '--transcript: one dispatch by its spawn number, instead of --step/--round');
    fs.int('limit', TranscriptDefaultLimit, `--transcript: entries per page (1..${TranscriptMaxLimit})`);
    fs.int('max-chars', TranscriptDefaultMaxChars, `--transcript: cut each text or tool input to this many characters (1..${TranscriptMaxMaxChars})`);
  },
  async run(cli, fs, args) {
    // --json also works after the verb (`pf watch <wi> --transcript
    // --json`): mirrored into the invocation's json so a refusal is the
    // typed envelope too (Go: ctx.JSON = true)
    if (boolFlag(fs, 'json')) (cli as { json: boolean }).json = true;
    transcriptFlagsValid(fs);
    if (args.length === 1 && args[0] !== '') {
      cli.bindRef(args[0]!); // a <project>#<seq> names its Cell in a shared directory (polyforge#291)
      return watchOnceVerb(cli, fs, args[0]!);
    }
    if (args.length > 1) throw new Error('watch: expected one work item id (with --once)');
    throw new Error('watch: a work item id is required (pf watch <wi> --once)');
  },
};

/** `pf watch <wi> --once` (and its --transcript and --artifact reads). */
async function watchOnceVerb(cli: CliContext, fs: FlagSet, wi: string): Promise<void> {
  if (boolFlag(fs, 'transcript')) return watchTranscriptVerb(cli, fs, wi);
  const rel = stringFlag(fs, 'artifact');
  if (rel !== '') {
    const raw = await watchArtifact(await cli.opContext(), { wi, path: rel });
    if (cli.json) {
      out(cli, raw);
      return;
    }
    const ans = decode(api.ArtifactAnswer, raw.toString('utf8')) ?? ({} as api.ArtifactAnswer);
    if (ans.pointer) {
      cli.stdout.write(`artifact:   ${ans.path ?? ''} (${ans.slug || ans.work_item || ''}, ${ans.status ?? ''}) — pointer only; the work item is not running\n`);
      return;
    }
    const content = typeof ans.content === 'string' ? Buffer.from(ans.content, 'base64') : Buffer.from(ans.content ?? new Uint8Array());
    cli.stdout.write(`artifact:   ${ans.path ?? ''} (${content.length} bytes)\n`);
    cli.stdout.write(content);
    if (content.length > 0 && content[content.length - 1] !== 0x0a) cli.stdout.write('\n');
    return;
  }
  const snap = await watchOnce(await cli.opContext(), { wi, after: intFlag(fs, 'after') });
  if (cli.json) {
    out(cli, marshal(protocol.WatchSnapshot, snap));
    return;
  }
  cli.stdout.write(formatOnce(snap, cli.now(), Number(intFlag(fs, 'events'))));
  // The notes live on the work item's AIHub, not in the station's snapshot: a failure to read them is a line, not an error.
  let notes: api.RunNotesList | undefined;
  let failure = '';
  try {
    notes = await fileNoteList(await cli.opContext(), { ref: wi });
  } catch (e) {
    failure = e instanceof Error ? e.message : String(e);
  }
  cli.stdout.write(formatNotes(notes, failure));
}

/** The flags that select or page a transcript. */
const transcriptOnlyFlags = ['step', 'round', 'spawn', 'limit', 'max-chars'];

/**
 * transcriptFlagsValid refuses a transcript flag without --transcript,
 * --transcript beside a snapshot read (--artifact, --events), the two
 * selections together, and an out-of-range value — never silently dropped
 * or clamped. Local (nothing is sent) and typed DAEMON-400, the code the
 * station gives the same invocation.
 */
function transcriptFlagsValid(fs: FlagSet): void {
  const bad = (detail: string): PfError => new PfError(ERROR_CODES.ErrDaemonBadInput, detail);
  if (!boolFlag(fs, 'transcript')) {
    for (const name of transcriptOnlyFlags) {
      if (fs.changed(name)) throw bad(`watch: --${name} belongs to --transcript (pf watch <wi> --transcript --${name} ...)`);
    }
    return;
  }
  for (const name of ['artifact', 'events']) {
    if (fs.changed(name)) throw bad(`watch: --transcript reads a conversation; --${name} belongs to the snapshot read (--once)`);
  }
  if (fs.changed('spawn') && (fs.changed('step') || fs.changed('round'))) {
    throw bad("watch: --spawn selects one dispatch; --step/--round select a step's round — not both");
  }
  for (const [name, min, max] of [
    ['round', 1n, 1n << 31n],
    ['spawn', 1n, 1n << 31n],
    ['after', 0n, 1n << 62n],
    ['limit', 1n, BigInt(TranscriptMaxLimit)],
    ['max-chars', 1n, BigInt(TranscriptMaxMaxChars)],
  ] as const) {
    const val = intFlag(fs, name);
    if (fs.changed(name) && (val < min || val > max)) throw bad(`watch: --${name} ${val} is out of range [${min}, ${max}]`);
  }
}

/** `pf watch <wi> --transcript`: the station's answer verbatim under --json, else one line per entry. */
async function watchTranscriptVerb(cli: CliContext, fs: FlagSet, wi: string): Promise<void> {
  const raw = await watchTranscript(await cli.opContext(), {
    wi,
    step: stringFlag(fs, 'step'),
    round: intFlag(fs, 'round'),
    spawn: intFlag(fs, 'spawn'),
    after: intFlag(fs, 'after'),
    limit: Number(intFlag(fs, 'limit')),
    maxChars: Number(intFlag(fs, 'max-chars')),
  });
  if (cli.json) {
    out(cli, raw);
    return;
  }
  let ans: protocol.TranscriptAnswer;
  try {
    ans = decode(protocol.TranscriptAnswer, raw.toString('utf8')) ?? ({} as protocol.TranscriptAnswer);
  } catch (e) {
    throw new WrappedError('watch: decode the transcript: ', e);
  }
  cli.stdout.write(renderTranscript(wi, ans));
}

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
