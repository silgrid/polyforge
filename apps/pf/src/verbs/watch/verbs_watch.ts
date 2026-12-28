// `pf watch`. The watch skill reads both --json forms: under --once the snapshot is re-encoded from the decoded
// protocol.WatchSnapshot (without the run notes); under --transcript the page is the station's answer verbatim.

import { watchArtifact, watchOnce, watchTranscript } from '@polyforge/execution';
import { renderTranscript } from '@polyforge/execution';
import { api, cli as cliTypes, decode, ERROR_CODES, marshal, protocol } from '@polyforge/contract/host';
import { PfError, WrappedError } from '@polyforge/kernel';
import type { Verb } from '../../kernel/command.ts';
import type { CliContext } from '../../kernel/context.ts';
import type { FlagSet } from '../../kernel/flag.ts';
import { socket } from '@polyforge/contract';
import { stationClient } from '@polyforge/execution';
import { status } from '../../transport/daemon.ts';
import { finishRead, out } from '../../render/index.ts';
import { renderStatus } from '../exec/render.ts';
import { fileNoteList } from '@polyforge/workitem';
import { formatNotes, formatOnce } from './render.ts';

export const TranscriptDefaultLimit = 200;
export const TranscriptMaxLimit = 1000;
export const TranscriptDefaultMaxChars = 4000;
export const TranscriptMaxMaxChars = 65536;

const boolFlag = (fs: FlagSet, name: string): boolean => fs.lookup(name)?.value.string() === 'true';
const stringFlag = (fs: FlagSet, name: string): string => fs.lookup(name)?.value.string() ?? '';
/** Exact: the kernel's int flags hold 64 bits. */
const intFlag = (fs: FlagSet, name: string): bigint => BigInt(fs.lookup(name)?.value.string() ?? '0');

export const watch: Verb = {
  usage:
    'pf watch --host | pf watch --events [--topics <list>] [--since epoch:seq] [--once]\n' +
    'pf watch <wi> --once [--json] [--after N] [--events N] [--artifact <relpath>]\n' +
    '       pf watch <wi> --transcript [--step <id>] [--round N] [--spawn N] [--after N] [--limit N] [--max-chars N] [--json]\n' +
    "                                                      (a step agent's conversation, from the capsule on this machine)",
  setup(fs) {
    fs.bool('once', false, 'print one snapshot of <wi> and exit (status, step, ages, latest events, run notes)');
    fs.int64('after', 0, '--once: only events with seq above this cursor; --transcript: only entries with seq above this cursor');
    fs.bool('host', false, 'host admission and job status');
    fs.string('events', '8', 'follow the event bus, or limit snapshot events with a number');
    fs.string('topics', '', 'comma-separated topics');
    fs.string('since', '', 'cursor epoch:seq');
    fs.string('artifact', '', '--once: read a capsule artifacts/<relpath> file (local holder or signed remote relay)');
    fs.bool('transcript', false, "read a step agent's conversation (messages, tool calls and results) from the work item's capsule on this machine");
    fs.string('step', '', "--transcript: the step (default: the latest dispatch's)");
    fs.int64('round', 0, "--transcript: the step's round (default: its latest)");
    fs.int64('spawn', 0, '--transcript: one dispatch by its spawn number, instead of --step/--round');
    fs.int('limit', TranscriptDefaultLimit, `--transcript: entries per page (1..${TranscriptMaxLimit})`);
    fs.int('max-chars', TranscriptDefaultMaxChars, `--transcript: cut each text or tool input to this many characters (1..${TranscriptMaxMaxChars})`);
  },
  async run(cli, fs, args) {
    transcriptFlagsValid(fs);
    const follow = stringFlag(fs, 'events') === 'stream';
    if (!follow && (fs.changed('topics') || fs.changed('since'))) throw new Error('watch: --topics and --since require --events');
    if (boolFlag(fs, 'host') || follow) {
      if (cli.task || cli.step) throw new PfError('DAEMON-403', 'host and event watch are not available to dispatched agents');
      if (args.length || boolFlag(fs, 'transcript') || stringFlag(fs, 'artifact')) throw new Error('watch: host and event watch take no work item');
      const engine = cli.engineFor('', cli.hostSocket());
      if (!follow) return finishRead(cli, await status(engine), source => decode(cliTypes.StatusResponse, source), s => renderStatus(cli.stdout, s), true);
      const query = new URLSearchParams({ topics: stringFlag(fs, 'topics') || 'host' });
      const since = stringFlag(fs, 'since');
      if (since) query.set('since', since);
      query.set('wait', '25s');
      do {
        const raw = await stationClient(engine)(socket.events, { query });
        const events = JSON.parse(raw.toString());
        for (const e of events) {
          cli.stdout.write(JSON.stringify(e) + '\n');
          query.set('since', `${e.epoch}:${e.seq}`);
        }
      } while (!boolFlag(fs, 'once'));
      return;
    }
    if (args.length === 1 && args[0] !== '') {
      cli.bindRef(args[0]!); // a <project>#<seq> names its Cell in a shared directory
      return watchOnceVerb(cli, fs, args[0]!);
    }
    if (args.length > 1) throw new Error('watch: expected one work item id (with --once)');
    throw new Error('watch: a work item id is required (pf watch <wi> --once)');
  },
};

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

const transcriptOnlyFlags = ['step', 'round', 'spawn', 'limit', 'max-chars'];

/** A misplaced or out-of-range flag is refused, never dropped or clamped; DAEMON-400 is the code the station gives the same invocation. */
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
