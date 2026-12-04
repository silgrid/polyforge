// verbs_step.ts — `pf step`: a workflow step's one entry point into the
// station (polyforge#286 dev.29 C6; Go: internal/polyforge/cli/
// verbs_step.go, plus the step's private copies of memoryShowWith,
// memoryWriterLine, memoryJSONWithContent and recallTypeFilter from
// verbs_aihub.go). Every subcommand is one POST /step/call:
//
//	pf step handoff --status <done|fail|blocked|cancel|waive|rewind> --body @file
//	                [--evidence <path>]… [--to <step>] [--per-owner <at>] [--reason "<one line>"]
//	pf step ask "<question>"
//	pf step recall [--type T] [--tags a,b] [--limit N] [--any] <query>
//	pf step memory show <id>
//	pf step remember --type experience.wrap --title S [--tags a,b] <content | - | @file>
//	pf step lock-check --repo <claim repo name>
//	pf step hub get|list|file|attrs|wrap-attrs|batch …
//
// Outside a step (no PF_WI_ID + PF_DAEMON_ID) it refuses before any
// request; inside one the station is the judge (the step token it gave the
// process, PF_STEP_TOKEN, rides as the Bearer). A step holds no aihub
// credential: the hub verbs reach aihub through the station, its writes are
// recorded pending. `pf step` sits on every step's hot path: this module
// imports only what the kernel already loaded, plus pf-core's stepmem.

import { readFileSync } from 'node:fs';
import { isAbsolute, posix } from 'node:path';
import { compact, compareKeys, decode, go, GoRawJSON, quote, api, type GoType } from '@polyforge/pf-core/contract';
import { gotext } from '@polyforge/pf-core/config';
import { check as stepmemCheck } from '@polyforge/pf-core/stepmem';
import type { Verb } from '../../kernel/command.ts';
import type { CliContext } from '../../kernel/context.ts';
import { FlagSet, goQuote, parseCommandArgs, StringList } from '../../kernel/flag.ts';
import type { EngineTransport, RawJSON } from '../../kernel/op.ts';
import { stepDaemonIDEnv, stepMarkerEnv } from '../../kernel/stepctx.ts';
import { finishAs, itemList, memoryAuthor, MemorySearchHit, orDash, out, renderMemories } from '../../render/index.ts';
import { callEngine, errnoText, goTrimSpace } from '../../transport/index.ts';

/**
 * capsule.MaxAskBytes (internal/common/capsule/asks.go): the bound of one
 * question. Kept here instead of importing @polyforge/pf-core/capsule so
 * the step path loads none of the capsule module; test/verbs-step pins it
 * equal to the capsule's.
 */
export const MaxAskBytes = 8 * 1024;

/** cli.go subFlags: one sub-action's flag set, its errors and usage on stderr. */
function subFlags(cli: CliContext, name: string): FlagSet {
  return new FlagSet('pf ' + name, cli.stderr);
}

/** The /step/call op: one call to the station (Go: ctx.stepCall), the answer's body as is. */
export async function stepCall(engine: EngineTransport, verb: string, args: unknown): Promise<RawJSON> {
  return callEngine(engine, 'POST', '/step/call', { body: { verb, args } });
}

async function call(cli: CliContext, verb: string, args: unknown): Promise<RawJSON> {
  return stepCall(await cli.engine(), verb, args);
}

export const step: Verb = {
  usage:
    'pf step handoff --status <done|fail|blocked|cancel|waive|rewind> --body @file [--evidence <path>]... [--to <step>] [--per-owner <at>] [--reason "<one line>"]\n' +
    '       pf step ask "<question>" | pf step ask - (stdin)\n' +
    '       pf step recall [--type T] [--tags a,b] [--limit N] [--any] <query>\n' +
    '       pf step memory show <id> [--max-bytes N]\n' +
    '       pf step remember --type experience.wrap --title S [--tags a,b] <content | - (stdin) | @file>\n' +
    '       pf step lock-check --repo <claim repo name>\n' +
    '       pf step hub get <wi>\n' +
    '       pf step hub list [--status S] [--bundle L] [--attr <path>=<value>]... [--limit N]\n' +
    '       pf step hub file --key K --lane L --goal G --content <text | @file> [--priority P] [--label X]...\n' +
    '       pf step hub attrs <wi | key:K> --set <key> <json | @file> [--if <path>=<value>]... [--per-owner <at>]\n' +
    '       pf step hub wrap-attrs <name> <json | @file>\n' +
    '       pf step hub batch <@ops.json | - (stdin)>',
  setup() {},
  async run(cli, _fs, args) {
    if (cli.step === '') {
      throw new Error(`step: runs inside a workflow step only (${stepMarkerEnv} and ${stepDaemonIDEnv} are not set): it is a step's entry point into the daemon that started it`);
    }
    if (args.length === 0) throw new Error('step: expected handoff, ask, recall, memory, remember or hub (see `pf help step`)');
    const [sub, ...rest] = args as [string, ...string[]];
    switch (sub) {
      case 'handoff':
        return stepHandoff(cli, rest);
      case 'ask':
        return stepAsk(cli, rest);
      case 'recall':
        return stepRecall(cli, rest);
      case 'memory':
        if (rest.length === 0 || rest[0] !== 'show') throw new Error('step memory: expected show <id>');
        return stepMemoryShow(cli, rest.slice(1));
      case 'remember':
        return stepRemember(cli, rest);
      case 'lock-check':
        return stepLockCheck(cli, rest);
      case 'hub':
        return stepHub(cli, rest);
    }
    throw new Error(`step: unknown subcommand ${goQuote(sub)} (see \`pf help step\`)`);
  },
};

// ---- handoff ---------------------------------------------------------------

const HandoffAnswer: GoType<{ step?: string; round?: number | bigint; spawn?: number | bigint; status?: string; path?: string }> = go.struct('cli.handoffAnswer', () => [
  go.field('step', go.string),
  go.field('round', go.int),
  go.field('spawn', go.int),
  go.field('status', go.string),
  go.field('path', go.string),
]);

/** filepath.Join(dir, p) for an absolute dir: joined and Cleaned (no trailing slash). */
function goJoin(dir: string, p: string): string {
  const j = posix.normalize(dir + '/' + p);
  return j.length > 1 && j.endsWith('/') ? j.slice(0, -1) : j;
}

async function stepHandoff(cli: CliContext, args: string[]): Promise<void> {
  const f = subFlags(cli, 'step handoff');
  const status = f.string('status', '', 'done | fail | blocked | cancel | waive | rewind');
  const body = f.string('body', '', "the body: @file (or - for stdin), carrying the template's seven sections");
  const evidence = new StringList();
  f.var(evidence, 'evidence', 'an evidence file inside the capsule (repeatable)');
  const to = f.string('to', '', 'rewind: the step to run again');
  const perOwner = f.string('per-owner', '', 'the stamp (at) of the owner message the status carries out');
  const reason = f.string('reason', '', 'one line: why');
  const rest = parseCommandArgs(f, args);
  if (rest.length > 0) throw new Error(`step handoff: unexpected argument ${goQuote(rest[0]!)} (the body is --body @file)`);
  const text = readAtArg(cli, 'step handoff --body', body.value, false);
  let paths: string[] | null = null;
  for (let p of evidence.items) {
    if (p !== '' && !isAbsolute(p)) p = goJoin(cli.cwd, p);
    (paths ??= []).push(p);
  }
  const raw = await call(cli, 'handoff', { status: status.value, body: text, evidence: paths, to: to.value, per_owner: perOwner.value, reason: reason.value });
  finishAs(cli, raw, HandoffAnswer, (r) => {
    cli.stdout.write(`handed off ${r.status ?? ''} (step ${r.step ?? ''}, round ${r.round ?? 0}, spawn ${r.spawn ?? 0}): the section is appended to ${r.path ?? ''} — now end your turn\n`);
  });
}

// ---- lock-check ------------------------------------------------------------

const LockCheckAnswer: GoType<{ repo?: string; status?: string }> = go.struct('cli.lockCheckAnswer', () => [go.field('repo', go.string), go.field('status', go.string)]);

async function stepLockCheck(cli: CliContext, args: string[]): Promise<void> {
  const f = subFlags(cli, 'step lock-check');
  const repo = f.string('repo', '', 'the claim repo name whose landing lease the daemon renews');
  const rest = parseCommandArgs(f, args);
  if (rest.length > 0) throw new Error(`step lock-check: unexpected argument ${goQuote(rest[0]!)}`);
  if (goTrimSpace(repo.value) === '') throw new Error('step lock-check: --repo <claim repo name> is required');
  const raw = await call(cli, 'lock-check', { repo: repo.value });
  finishAs(cli, raw, LockCheckAnswer, (l) => cli.stdout.write(`lock-check ${l.repo ?? ''}: ${l.status ?? ''}\n`));
}

// ---- ask -------------------------------------------------------------------

const AskAnswer: GoType<{ at?: string; step?: string; spawn?: number | bigint }> = go.struct('cli.askAnswer', () => [go.field('at', go.string), go.field('step', go.string), go.field('spawn', go.int)]);

/** What `pf step ask -h` / `--help` prints (polyforge#68): the literal "--help" never travels to the owner. */
export const stepAskUsage = `usage: pf step ask "<question>" | pf step ask - (stdin)

The dispatch's question to the owner: the daemon shows it to the owner and
the reply comes back as this step's next turn. The question is the
positional words joined, or "-" to read it from stdin. ask takes no flags:
-h and --help print this usage (exit 0, nothing is sent); any other
question whose first word starts with "-" (the lone "-" excepted) is
refused before any call — quote the "-" word inside the question, or
read the question from stdin.`;

async function stepAsk(cli: CliContext, args: string[]): Promise<void> {
  if (args.length > 0 && (args[0] === '-h' || args[0] === '--help')) {
    cli.stdout.write(stepAskUsage + '\n');
    return;
  }
  const text = askText(cli, args);
  const raw = await call(cli, 'ask', { text });
  finishAs(cli, raw, AskAnswer, (l) => {
    cli.stdout.write(`asked (step ${l.step ?? ''}, spawn ${l.spawn ?? 0}, ${l.at ?? ''}): now end your turn — the daemon shows the question to the owner and brings the reply back into this session\n`);
  });
}

/**
 * The question: the positional words joined, or stdin for "-"; non-empty
 * after trimming, valid UTF-8, at most MaxAskBytes bytes. (A Go string:
 * an invalid stdin byte stays visible as a lone surrogate; argv reaches
 * node already decoded.)
 */
export function askText(cli: Pick<CliContext, 'stdin'>, args: readonly string[]): string {
  let text: string;
  if (args.length === 1 && args[0] === '-') {
    text = gotext.decodeGoString(cli.stdin.readAll().subarray(0, MaxAskBytes + 1));
  } else if (args.length >= 1) {
    const w = args[0]!;
    if (w.startsWith('-') && w !== '-') {
      throw new Error(`ask: the first word ${goQuote(w)} starts with "-" and was not sent: ask takes no flags (for its usage: pf step ask --help) — put the "-" word in quotes inside the question (pf step ask "about ${w} …"), or read the whole question from stdin: pf step ask -`);
    }
    text = args.join(' ');
  } else {
    throw new Error('ask: the question is required (`pf step ask "<question>"`, or `pf step ask -` with the question on stdin)');
  }
  text = gotext.trimSpace(text);
  if (text === '') throw new Error('ask: the question is empty');
  const n = gotext.goLen(text);
  if (n > MaxAskBytes) throw new Error(`ask: the question is ${n} bytes, over the ${MaxAskBytes}-byte bound: ask the one thing you need and put the detail in an artifact`);
  if (!text.isWellFormed()) throw new Error('ask: the question is not valid UTF-8');
  return text;
}

// ---- recall ----------------------------------------------------------------

/**
 * recallTypeFilter (verbs_aihub.go): a plain value, a trailing ".*"
 * prefix, or "*" (no filter); any other "*" placement is refused.
 */
export function recallTypeFilter(memType: string): string {
  const bad = (): Error => new Error(`recall: --type must be a plain value (e.g. experience.debug), a trailing .* prefix (e.g. experience.*), or * for all types; got ${goQuote(memType)}`);
  if (memType === '' || memType === '*') return '';
  if (memType.endsWith('.*')) {
    const prefix = memType.slice(0, -2);
    if (prefix !== '' && !prefix.includes('*')) return memType;
    throw bad();
  }
  if (memType.includes('*')) throw bad();
  return memType;
}

const HitList = itemList(MemorySearchHit);

async function stepRecall(cli: CliContext, args: string[]): Promise<void> {
  const f = subFlags(cli, 'step recall');
  const memType = f.string('type', '', 'memory type: exact, a trailing .* prefix, or *');
  const tags = f.string('tags', '', 'comma-separated tags');
  const limit = f.int('limit', 20, 'max results (1..200)');
  const anyMatch = f.bool('any', false, 'ranked any-term match instead of every-word');
  const rest = parseCommandArgs(f, args);
  const q = goTrimSpace(rest.join(' '));
  if (q === '') throw new Error('step recall: a query is required (a step searches only)');
  if (limit.value < 1 || limit.value > 200) throw new Error('step recall: --limit must be 1..200');
  const a: Record<string, unknown> = { q, type: recallTypeFilter(memType.value), limit: limit.value };
  if (tags.value !== '') a.tags = tags.value.split(',');
  if (anyMatch.value) a.match = 'any';
  const raw = await call(cli, 'recall', a);
  finishAs(cli, raw, HitList, (l) => {
    const items = l.items ?? [];
    cli.stdout.write(`${items.length} hit(s)\n`);
    renderMemories(cli.stdout, items);
  });
}

// ---- memory show (Go memoryShowWith over the step's read) --------------------

/** defaultMemoryShowCap: the human-mode body cap, 256 KiB. */
const defaultMemoryShowCap = 262144;

/** memoryMetaView: the human header's decode of the memory metadata. */
interface MemoryMetaView {
  id?: string;
  type?: string;
  title?: string;
  owner_user_id?: string;
  owner_display_name?: string;
  writer_kind?: string | null;
  writer_details?: unknown;
  visibility?: string;
  updated_at?: string;
  content_len?: number | bigint;
}
const MemoryMetaView: GoType<MemoryMetaView> = go.struct('cli.memoryMetaView', () => [
  go.field('id', go.string),
  go.field('type', go.string),
  go.field('title', go.string),
  go.field('owner_user_id', go.string),
  go.field('owner_display_name', go.string),
  go.field('writer_kind', go.ptr(go.string)),
  go.field('writer_details', go.raw),
  go.field('visibility', go.string),
  go.field('updated_at', go.string),
  go.field('content_len', go.int),
]);

const StepMemoryDoc: GoType<{ meta?: unknown; content?: string }> = go.struct('cli.stepMemoryDoc', () => [go.field('meta', go.raw), go.field('content', go.string)]);

/** ctx.stepReadMemory: one memory of the step's project through its call — the metadata's raw JSON and the body. */
async function stepReadMemory(cli: CliContext, id: string): Promise<{ meta: GoRawJSON; body: Buffer }> {
  const raw = await call(cli, 'memory.show', { id });
  let doc: { meta?: unknown; content?: string } | undefined;
  try {
    doc = decode(StepMemoryDoc, raw.toString('utf8'));
  } catch {
    doc = undefined;
  }
  if (!doc || !(doc.meta instanceof GoRawJSON) || doc.meta.text.length === 0) throw new Error('step memory show: the daemon\'s answer is unreadable');
  return { meta: doc.meta, body: Buffer.from(doc.content ?? '', 'utf8') };
}

/** memoryWriterLine: "kind (k=v, …)" with the valued details, keys sorted; "-" when no kind. */
export function memoryWriterLine(kind: string | null | undefined, details: unknown): string {
  if (kind === null || kind === undefined) return '-';
  let d: Record<string, unknown> | null;
  try {
    d = decode(go.map(go.raw), details instanceof GoRawJSON ? details.text : '') as Record<string, unknown> | null;
  } catch {
    return kind;
  }
  if (d === null) return kind;
  const parts: string[] = [];
  for (const k of Object.keys(d).sort(compareKeys)) {
    const text = (d[k] as GoRawJSON).text;
    let v: unknown;
    try {
      v = decode(go.any, text);
    } catch {
      parts.push(k + '=' + text);
      continue;
    }
    if (v === null || v === '') continue;
    parts.push(k + '=' + (typeof v === 'string' ? v : text));
  }
  return parts.length === 0 ? kind : `${kind} (${parts.join(', ')})`;
}

/** memoryJSONWithContent: the server's metadata bytes with one added top-level "content" member. */
export function memoryJSONWithContent(meta: GoRawJSON, content: Buffer): string {
  const s = meta.text.replace(/[ \t\r\n]+$/, '');
  if (s.endsWith('}')) return s.slice(0, -1) + ',"content":' + quote(gotext.decodeGoString(content)) + '}';
  throw new Error('memory show: metadata is not a JSON object (unexpected server response)');
}

async function stepMemoryShow(cli: CliContext, args: string[]): Promise<void> {
  const name = 'step memory show';
  const f = subFlags(cli, name);
  const maxBytes = f.int('max-bytes', defaultMemoryShowCap, 'human-mode body cap in bytes (default 262144; 0 = unlimited)');
  const rest = parseCommandArgs(f, args);
  if (rest.length !== 1) throw new Error(`${name}: expected exactly one memory id`);
  const capBytes = maxBytes.value;
  if (capBytes < 0) throw new Error(`${name}: --max-bytes must be >= 0 (0 = unlimited)`);
  const { meta: metaRaw, body } = await stepReadMemory(cli, rest[0]!);
  let meta: MemoryMetaView;
  try {
    meta = decode(MemoryMetaView, metaRaw.text) ?? {};
  } catch (e) {
    throw new Error(`memory show: metadata decode: ${(e as Error).message}`, { cause: e });
  }
  if (cli.json) {
    out(cli, memoryJSONWithContent(metaRaw, body));
    return;
  }
  const w = cli.stdout;
  w.write(`id: ${meta.id ?? ''}\n`);
  w.write(`type: ${meta.type ?? ''}\n`);
  w.write(`title: ${orDash(meta.title ?? '')}\n`);
  w.write(`author: ${memoryAuthor(meta.owner_display_name ?? '', meta.owner_user_id ?? '')}\n`);
  w.write(`writer: ${memoryWriterLine(meta.writer_kind, meta.writer_details)}\n`);
  w.write(`visibility: ${meta.visibility ?? ''}\n`);
  w.write(`updated: ${meta.updated_at ?? ''}\n`);
  w.write(`content_len: ${meta.content_len ?? 0}\n`);
  w.write('\n');
  const truncated = capBytes > 0 && body.length > capBytes;
  const shown = truncated ? body.subarray(0, capBytes) : body;
  w.write(shown);
  if (shown.length === 0 || shown[shown.length - 1] !== 0x0a) w.write('\n');
  if (truncated) w.write(`[truncated: showed ${capBytes} of ${body.length} bytes — use --max-bytes 0 for the full body]\n`);
}

// ---- remember --------------------------------------------------------------

async function stepRemember(cli: CliContext, args: string[]): Promise<void> {
  const f = subFlags(cli, 'step remember');
  const memType = f.string('type', '', 'memory type (a step stores experience.wrap)');
  const title = f.string('title', '', 'memory title');
  const tags = f.string('tags', '', 'comma-separated tags');
  const rest = parseCommandArgs(f, args);
  let content = '';
  if (rest.length === 1 && (rest[0] === '-' || rest[0]!.startsWith('@'))) content = readAtArg(cli, 'step remember', rest[0]!, true);
  else if (rest.length >= 1) content = rest.join(' ');
  let tagList: string[] | null = null;
  for (let t of tags.value.split(',')) {
    t = goTrimSpace(t);
    if (t !== '') (tagList ??= []).push(t);
  }
  const t = goTrimSpace(title.value);
  const why = stepmemCheck(memType.value, t, tagList, content);
  if (why !== '') throw new Error(`step remember: refused — ${why}`);
  const raw = await call(cli, 'remember', { type: memType.value, title: t, tags: tagList, content });
  finishAs(cli, raw, api.Memory, (m) => cli.stdout.write(`stored ${m.id ?? ''} (type ${m.type ?? ''}, visibility ${m.visibility ?? ''})\n`));
}

// ---- hub -------------------------------------------------------------------

const HubWriteAnswer: GoType<{ pending?: string[] | null; note?: string }> = go.struct('cli.hubWriteAnswer', () => [go.field('pending', go.slice(go.string)), go.field('note', go.string)]);

async function stepHub(cli: CliContext, args: string[]): Promise<void> {
  if (args.length === 0) throw new Error('step hub: expected get, list, file, attrs, wrap-attrs or batch');
  const [verb, ...rest] = args as [string, ...string[]];
  const f = subFlags(cli, 'step hub ' + verb);
  let a: Record<string, unknown>;
  switch (verb) {
    case 'get': {
      const pos = parseCommandArgs(f, rest);
      if (pos.length !== 1) throw new Error('step hub get: expected exactly one work item');
      a = { wi: pos[0] };
      break;
    }
    case 'list': {
      const status = f.string('status', '', 'work item status');
      const bundle = f.string('bundle', '', 'lane (bundle) name');
      const attrs = new StringList();
      f.var(attrs, 'attr', '<path>=<value>: the attr at the dot path is that string (repeatable)');
      const limit = f.int('limit', 0, "max items (aihub's default when 0)");
      parseCommandArgs(f, rest);
      a = { status: status.value, bundle: bundle.value, attrs: listOrNull(attrs), limit: limit.value };
      break;
    }
    case 'file': {
      const key = f.string('key', '', "the ticket's identity (a replay finds it filed under it)");
      const lane = f.string('lane', '', 'the lane the ticket is filed on');
      const goal = f.string('goal', '', "the ticket's goal");
      const content = f.string('content', '', "the ticket's body: text or @file");
      const priority = f.string('priority', '', "the ticket's priority");
      const labels = new StringList();
      f.var(labels, 'label', 'a label (repeatable)');
      parseCommandArgs(f, rest);
      const body = readAtArg(cli, 'step hub file --content', content.value, true);
      a = { key: key.value, lane: lane.value, goal: goal.value, content: body, priority: priority.value, labels: listOrNull(labels) };
      break;
    }
    case 'attrs': {
      const key = f.string('set', '', "the top-level attrs key written whole (one of the step's hub.attrs); its value is the positional JSON or @file");
      const conds = new StringList();
      f.var(conds, 'if', '<path>=<value>: the write is made only while the attr at the dot path is that string (repeatable)');
      const perOwner = f.string('per-owner', '', 'the stamp (at) of the owner message the write carries out');
      const pos = parseCommandArgs(f, rest);
      if (pos.length !== 2) throw new Error('step hub attrs: expected <wi | key:K> --set <key> <json | @file>');
      const raw = readJSONArg(cli, 'step hub attrs --set ' + key.value, pos[1]!);
      const ifs: Record<string, string> = {};
      for (const c of conds.items) {
        const i = c.indexOf('=');
        if (i < 0 || i === 0) throw new Error(`step hub attrs: --if ${goQuote(c)} is not <path>=<value>`);
        ifs[c.slice(0, i)] = c.slice(i + 1);
      }
      a = { target: pos[0], name: key.value, value: raw, if: ifs, per_owner: perOwner.value };
      break;
    }
    case 'wrap-attrs': {
      const pos = parseCommandArgs(f, rest);
      if (pos.length !== 2) throw new Error('step hub wrap-attrs: expected <name> <json | @file>');
      a = { name: pos[0], value: readJSONArg(cli, 'step hub wrap-attrs', pos[1]!) };
      break;
    }
    case 'batch': {
      const pos = parseCommandArgs(f, rest);
      if (pos.length !== 1) throw new Error('step hub batch: expected <@ops.json | ->');
      const raw = readJSONArg(cli, 'step hub batch', pos[0]!);
      a = { ops: batchOps(raw) };
      break;
    }
    default:
      throw new Error(`step hub: unknown verb ${goQuote(verb)} (get, list, file, attrs, wrap-attrs, batch)`);
  }
  const raw = await call(cli, 'hub.' + verb, a);
  if (verb === 'get' || verb === 'list') {
    out(cli, raw);
    return;
  }
  finishAs(cli, raw, HubWriteAnswer, (r) => {
    const pending = r.pending ?? [];
    cli.stdout.write(pending.length === 0 ? `${r.note ?? ''}\n` : `${pending.join(', ')}: ${r.note ?? ''}\n`);
  });
}

/** A repeatable flag's values as Go's []string(list): nil (null) when none was given. */
function listOrNull(l: StringList): string[] | null {
  return l.items.length === 0 ? null : [...l.items];
}

/** The ops of `pf step hub batch`: a JSON array of writes, each element kept as written; null is the empty list (a recorded no-op). */
function batchOps(raw: GoRawJSON): GoRawJSON[] {
  let ops: unknown[] | null;
  try {
    ops = decode(go.slice(go.raw), raw.text) as unknown[] | null;
  } catch {
    // json.Unmarshal's *UnmarshalTypeError for a well-formed non-array document
    const c = raw.text.trimStart()[0];
    const what = c === '{' ? 'object' : c === '"' ? 'string' : c === 't' || c === 'f' ? 'bool' : 'number';
    throw new Error(`step hub batch: the ops file is a JSON array of writes ({"verb": "file"|"attrs"|"wrap-attrs", …}): json: cannot unmarshal ${what} into Go value of type []json.RawMessage`);
  }
  return (ops ?? []) as GoRawJSON[];
}

// ---- argument readers --------------------------------------------------------

/** os.ReadFile's *PathError text: "<op> <path>: <strerror>" (open, or read for a directory). */
function readFileErr(path: string, e: unknown): string {
  const err = e as NodeJS.ErrnoException;
  const op = err.syscall === 'read' ? 'read' : 'open';
  return `${op} ${path}: ${err.code === 'EISDIR' ? 'is a directory' : errnoText(err.code)}`;
}

/**
 * readAtArg: @file reads the file (relative to the cwd), "-" reads stdin
 * (at most 1 MiB), anything else is the text itself when inline is
 * allowed. The text is a Go string (an invalid byte stays one byte).
 */
export function readAtArg(cli: Pick<CliContext, 'stdin' | 'cwd'>, what: string, v: string, inline: boolean): string {
  if (v === '-') return gotext.decodeGoString(cli.stdin.readAll().subarray(0, 1 << 20));
  if (v.startsWith('@')) {
    const path = v.slice(1);
    try {
      return gotext.decodeGoString(readFileSync(isAbsolute(path) ? path : goJoin(cli.cwd, path)));
    } catch (e) {
      throw new Error(`${what}: ${readFileErr(path, e)}`, { cause: e });
    }
  }
  if (inline) return v;
  if (v === '') throw new Error(`${what} is required (@file, or - for stdin)`);
  throw new Error(`${what} is @file (or - for stdin), not inline text`);
}

/** readJSONArg: one JSON document, inline or @file / "-", kept as written. */
export function readJSONArg(cli: Pick<CliContext, 'stdin' | 'cwd'>, what: string, v: string): GoRawJSON {
  if (v === '') throw new Error(`${what} is required (JSON, @file or -)`);
  const text = readAtArg(cli, what, v, true);
  try {
    compact(text);
  } catch {
    throw new Error(`${what} is not valid JSON`);
  }
  return new GoRawJSON(text);
}
