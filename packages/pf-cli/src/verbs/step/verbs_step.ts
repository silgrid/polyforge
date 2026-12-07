// verbs_step.ts — `pf step`: a workflow step's one entry point into the
// station (polyforge#286 dev.29 C6; Go: internal/polyforge/cli/
// verbs_step.go; recallTypeFilter and memoryShowWith are src/shared/
// memory.ts). Every subcommand is one POST /step/call:
//
//	pf step handoff --status <done|fixup|fail|blocked|cancel|waive|rewind> --body @file
//	                [--evidence <path>]… [--to <step>] [--per-owner <at>] [--reason "<one line>"] [--park <kind>]
//	                [--accepts <result file>]…
//	pf step ask "<question>"
//	pf step recall [--type T] [--tags a,b] [--limit N] [--any] <query>
//	pf step memory show <id>
//	pf step remember --type experience.wrap --title S [--tags a,b] <content | - | @file>
//	pf step lock-check --repo <claim repo name>
//	pf step heavy [--] <command> [args]…
//	pf step hub get|list|file|attrs|wrap-attrs|batch …
//	pf step note --kind K --title T [--evidence E]... [<reason> | - | @file]
//	pf step note list | pf step note mark <id> --as <mark> [--reason R]
//	pf step followup --title T [--area A] [--severity S] [--note N] [--recurs F] [<text> | - | @file]
//	pf step followup list [--mine] [--state S] [--area A]
//
// Outside a step (no PF_WI_ID + PF_DAEMON_ID) it refuses before any
// request; inside one the station is the judge (the step token it gave the
// process, PF_STEP_TOKEN, rides as the Bearer). A step holds no aihub
// credential: the hub verbs reach aihub through the station, its writes are
// recorded pending. `pf step` sits on every step's hot path: this module
// imports only what the kernel already loaded, plus pf-core's stepmem.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { isAbsolute } from 'node:path';
import { compact, decode, go, GoRawJSON, api, type GoType } from '@polyforge/pf-core/contract';
import * as gostd from '@polyforge/pf-core/gostd';
import { check as stepmemCheck } from '@polyforge/pf-core/stepmem';
import { ExitStatus, type Verb } from '../../kernel/command.ts';
import type { CliContext } from '../../kernel/context.ts';
import { parseCommandArgs, StringList, subFlags } from '../../kernel/flag.ts';
import type { EngineTransport, RawJSON } from '../../kernel/op.ts';
import { stepDaemonIDEnv, stepMarkerEnv } from '../../kernel/stepctx.ts';
import { finishAs, itemList, MemorySearchHit, out, renderMemories } from '../../render/index.ts';
import { memoryShowWith, recallTypeFilter } from '../../shared/memory.ts';
import { callEngine } from '../../transport/index.ts';
import * as d from '../exec/daemon.ts';

/**
 * capsule.MaxAskBytes (internal/common/capsule/asks.go): the bound of one
 * question. Kept here instead of importing @polyforge/pf-core/capsule so
 * the step path loads none of the capsule module; test/verbs-step pins it
 * equal to the capsule's.
 */
export const MaxAskBytes = 8 * 1024;

/** The /step/call op: one call to the station (Go: ctx.stepCall), the answer's body as is. */
export async function stepCall(engine: EngineTransport, verb: string, args: unknown): Promise<RawJSON> {
  return callEngine(engine, 'POST', '/step/call', { body: { verb, args } });
}

async function call(cli: CliContext, verb: string, args: unknown): Promise<RawJSON> {
  return stepCall(await cli.engine(), verb, args);
}

export const step: Verb = {
  usage:
    'pf step handoff --status <done|fixup|fail|blocked|cancel|waive|rewind> --body @file [--evidence <path>]... [--to <step>] [--per-owner <at>] [--reason "<one line>"] [--park question|human-gate|approval|env] [--accepts <result file>]...\n' +
    '       pf step ask "<question>" | pf step ask - (stdin)\n' +
    '       pf step recall [--type T] [--tags a,b] [--limit N] [--any] <query>\n' +
    '       pf step memory show <id> [--max-bytes N]\n' +
    '       pf step remember --type experience.wrap --title S [--tags a,b] <content | - (stdin) | @file>\n' +
    '       pf step lock-check --repo <claim repo name>\n' +
    '       pf step heavy [--] <command> [args]...\n' +
    '       pf step hub get <wi>\n' +
    '       pf step hub list [--status S] [--bundle L] [--attr <path>=<value>]... [--limit N]\n' +
    '       pf step hub file --key K --lane L --goal G --content <text | @file> [--priority P] [--label X]...\n' +
    '       pf step hub attrs <wi | key:K> --set <key> <json | @file> [--if <path>=<value>]... [--per-owner <at>]\n' +
    '       pf step hub wrap-attrs <name> <json | @file>\n' +
    '       pf step hub batch <@ops.json | - (stdin)>\n' +
    '       pf step note --kind <decision|question|notice|out-of-scope|risk> --title "<one line>" [--evidence "<command → exit, file:line>"]... [<reason> | - (stdin) | @file]\n' +
    '       pf step note list\n' +
    '       pf step note mark <id> --as <handled|pending|follow-up|dropped> [--reason "<one line>"]\n' +
    '       pf step followup --title "<one line>" [--area A] [--severity S] [--note <note id>] [--recurs <follow-up id>] [<text> | - (stdin) | @file]\n' +
    '       pf step followup list [--mine] [--state <unclaimed|claimed|dismissed|all>] [--area A]\n' +
    '       pf step note --wi <id> ... | pf step note list --wi <id>   (outside a step: a work item your session claimed with pf submit --session)',
  setup() {},
  async run(cli, _fs, args) {
    if (cli.step === '' && args[0] === 'note') return sessionNote(cli, args.slice(1));
    if (cli.step === '') {
      throw new Error(`step: runs inside a workflow step only (${stepMarkerEnv} and ${stepDaemonIDEnv} are not set): it is a step's entry point into the daemon that started it`);
    }
    if (args.length === 0) throw new Error('step: expected handoff, ask, recall, memory, remember, lock-check, heavy, hub, note or followup (see `pf help step`)');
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
        return memoryShowWith(cli, 'step memory show', rest.slice(1), (id) => stepReadMemory(cli, id));
      case 'remember':
        return stepRemember(cli, rest);
      case 'lock-check':
        return stepLockCheck(cli, rest);
      case 'hub':
        return stepHub(cli, rest);
      case 'heavy':
        return stepHeavy(cli, rest);
      case 'note':
        return stepNote(cli, rest);
      case 'followup':
        return stepFollowup(cli, rest);
    }
    throw new Error(`step: unknown subcommand ${gostd.goQuote(sub)} (see \`pf help step\`)`);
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

async function stepHandoff(cli: CliContext, args: string[]): Promise<void> {
  const f = subFlags(cli, 'step handoff');
  const status = f.string('status', '', 'done | fixup | fail | blocked | cancel | waive | rewind');
  const body = f.string('body', '', "the body: @file (or - for stdin), carrying the template's seven sections");
  const evidence = new StringList();
  f.var(evidence, 'evidence', 'an evidence file inside the capsule (repeatable)');
  const to = f.string('to', '', 'rewind: the step to run again');
  const perOwner = f.string('per-owner', '', 'the stamp (at) of the owner message the status carries out');
  const reason = f.string('reason', '', 'one line: why');
  const park = f.string('park', '', 'blocked: why the work item parks — question | human-gate | approval | env (default env)');
  const accepts = new StringList();
  f.var(accepts, 'accepts', "with --per-owner on done or waive: a result file whose reds the owner's message releases for the whole work item (repeatable)");
  const rest = parseCommandArgs(f, args);
  if (rest.length > 0) throw new Error(`step handoff: unexpected argument ${gostd.goQuote(rest[0]!)} (the body is --body @file)`);
  const text = readAtArg(cli, 'step handoff --body', body.value, false);
  let paths: string[] | null = null;
  for (let p of evidence.items) {
    if (p !== '' && !isAbsolute(p)) p = gostd.join(cli.cwd, p);
    (paths ??= []).push(p);
  }
  const accepted = accepts.items.map(p => (p !== '' && !isAbsolute(p) ? gostd.join(cli.cwd, p) : p));
  const raw = await call(cli, 'handoff', { status: status.value, body: text, evidence: paths, to: to.value, per_owner: perOwner.value, reason: reason.value,
    ...(park.value !== '' ? { park: park.value } : {}), ...(accepted.length > 0 ? { accepts: accepted } : {}) });
  finishAs(cli, raw, HandoffAnswer, (r) => {
    cli.stdout.write(`handed off ${r.status ?? ''} (step ${r.step ?? ''}, round ${r.round ?? 0}, spawn ${r.spawn ?? 0}): the section is appended to ${r.path ?? ''} — now end your turn\n`);
  });
}

// ---- heavy -----------------------------------------------------------------

/** EX_TEMPFAIL: still queued at the wait bound; the same line run again keeps its place. */
export const HeavyStillQueuedExit = 75;
/** The renew cadence while the command runs (the station drops a lease 90 s after its last call). */
export const HeavyRenewMs = 30_000;
/** One wait call's hold (the station caps it at 20 s). */
const heavyWaitMs = 20_000;
/** The longest the verb waits for a slot before it hands the wait back to the caller. */
const heavyMaxWaitMs = 10 * 60_000;
/** The command environment's variable an enclosing lease rides in: a nested `pf step heavy` re-enters it. */
export const HeavyLeaseEnv = 'PF_HEAVY_LEASE';
/** The call bounds of a step's shell (claude's Bash maximum, the station's tool window), both in ms. */
const callBoundEnvs = ['BASH_MAX_TIMEOUT_MS', 'PF_TOOL_WINDOW_MS'] as const;

const HeavyAnswer: GoType<{ lease?: string; granted?: boolean; reentrant?: boolean; position?: number | bigint; reason?: string }> = go.struct('cli.heavyAnswer', () => [
  go.field('lease', go.string),
  go.field('granted', go.bool),
  go.field('reentrant', go.bool),
  go.field('position', go.int),
  go.field('reason', go.string),
]);

/** The tightest call bound the step's environment declares (0 = none). */
function callBoundMs(env: Readonly<Record<string, string | undefined>>): number {
  let bound = 0;
  for (const name of callBoundEnvs) {
    const n = Number((env[name] ?? '').trim());
    if (Number.isInteger(n) && n > 0 && (bound === 0 || n < bound)) bound = n;
  }
  return bound;
}

/**
 * `pf step heavy [--] <command> [args]…`: runs one heavy command (a test run, a replay) under a slot of the Host's
 * heavy-run queue and exits with its status. The wait stays inside half the step's call bound: past it the verb
 * exits 75 and the same line run again keeps its place. The command sees its call bounds shortened by the wait, so
 * a script that derives its deadline from them still ends inside this call.
 */
async function stepHeavy(cli: CliContext, args: string[]): Promise<void> {
  const argv = args[0] === '--' ? args.slice(1) : args;
  if (argv.length === 0) throw new Error('step heavy: the command to run is required: pf step heavy [--] <command> [args]...');
  const started = Date.now();
  const bound = callBoundMs(cli.env);
  const maxWait = bound > 0 ? Math.min(heavyMaxWaitMs, Math.floor(bound / 2)) : heavyMaxWaitMs;
  const key = createHash('sha256').update(JSON.stringify([cli.cwd, ...argv])).digest('hex').slice(0, 32);
  const answer = async (verb: string, a: unknown) => decode(HeavyAnswer, gostd.decodeGoString(await call(cli, verb, a))) ?? {};
  let a = await answer('heavy.enter', { key, outer: cli.env[HeavyLeaseEnv] ?? '' });
  const lease = a.lease ?? '';
  let said = '';
  while (!(a.granted ?? false)) {
    const line = `pf step heavy: queued at position ${Number(a.position ?? 0)} (${a.reason ?? ''})`;
    if (line !== said) cli.stderr.write(line + '\n');
    said = line;
    const left = maxWait - (Date.now() - started);
    if (left <= 0) {
      cli.stderr.write(`pf step heavy: still queued after ${Math.round(maxWait / 1000)} s; the place is kept for 90 s — run the same line again\n`);
      throw new ExitStatus(HeavyStillQueuedExit);
    }
    a = await answer('heavy.wait', { lease, wait_ms: Math.min(heavyWaitMs, left) });
  }
  const waited = Date.now() - started;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(cli.env)) if (v !== undefined) env[k] = v;
  if (lease !== '') env[HeavyLeaseEnv] = lease;
  for (const name of callBoundEnvs) {
    const n = Number((env[name] ?? '').trim());
    if (Number.isInteger(n) && n > 0) env[name] = String(Math.max(1, n - waited));
  }
  const renew = lease === '' ? null : setInterval(() => void call(cli, 'heavy.renew', { lease }).catch(() => {}), HeavyRenewMs);
  let code: number;
  try {
    code = await runChild(cli, argv, env);
  } finally {
    if (renew !== null) clearInterval(renew);
    if (lease !== '') await call(cli, 'heavy.release', { lease }).catch(() => {});
  }
  if (code !== 0) throw new ExitStatus(code);
}

/** Runs the command with its output relayed to the verb's own streams; answers its exit status (128+n on a signal). */
function runChild(cli: CliContext, argv: string[], env: Record<string, string>): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(argv[0]!, argv.slice(1), { cwd: cli.cwd, env, stdio: ['inherit', 'pipe', 'pipe'] });
    const forward = (sig: NodeJS.Signals) => () => void child.kill(sig);
    const onTerm = forward('SIGTERM');
    const onInt = forward('SIGINT');
    process.on('SIGTERM', onTerm);
    process.on('SIGINT', onInt);
    child.stdout.on('data', (b: Buffer) => cli.stdout.write(b.toString()));
    child.stderr.on('data', (b: Buffer) => cli.stderr.write(b.toString()));
    const done = (n: number) => {
      process.off('SIGTERM', onTerm);
      process.off('SIGINT', onInt);
      resolve(n);
    };
    child.on('error', (e) => {
      cli.stderr.write(`pf step heavy: ${argv[0]}: ${e.message}\n`);
      done(127);
    });
    child.on('close', (c, sig) => done(c ?? (sig ? 128 + (signalNumber(sig) ?? 0) : 1)));
  });
}

/** The number of a signal name (os.constants.signals). */
function signalNumber(sig: NodeJS.Signals): number | undefined {
  return (osConstants.signals as Record<string, number>)[sig];
}

// ---- lock-check ------------------------------------------------------------

const LockCheckAnswer: GoType<{ repo?: string; status?: string }> = go.struct('cli.lockCheckAnswer', () => [go.field('repo', go.string), go.field('status', go.string)]);

async function stepLockCheck(cli: CliContext, args: string[]): Promise<void> {
  const f = subFlags(cli, 'step lock-check');
  const repo = f.string('repo', '', 'the claim repo name whose landing lease the daemon renews');
  const rest = parseCommandArgs(f, args);
  if (rest.length > 0) throw new Error(`step lock-check: unexpected argument ${gostd.goQuote(rest[0]!)}`);
  if (gostd.trimSpace(repo.value) === '') throw new Error('step lock-check: --repo <claim repo name> is required');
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
    text = gostd.decodeGoString(cli.stdin.readAll().subarray(0, MaxAskBytes + 1));
  } else if (args.length >= 1) {
    const w = args[0]!;
    if (w.startsWith('-') && w !== '-') {
      throw new Error(`ask: the first word ${gostd.goQuote(w)} starts with "-" and was not sent: ask takes no flags (for its usage: pf step ask --help) — put the "-" word in quotes inside the question (pf step ask "about ${w} …"), or read the whole question from stdin: pf step ask -`);
    }
    text = args.join(' ');
  } else {
    throw new Error('ask: the question is required (`pf step ask "<question>"`, or `pf step ask -` with the question on stdin)');
  }
  text = gostd.trimSpace(text);
  if (text === '') throw new Error('ask: the question is empty');
  const n = gostd.goLen(text);
  if (n > MaxAskBytes) throw new Error(`ask: the question is ${n} bytes, over the ${MaxAskBytes}-byte bound: ask the one thing you need and put the detail in an artifact`);
  if (!text.isWellFormed()) throw new Error('ask: the question is not valid UTF-8');
  return text;
}

// ---- recall ----------------------------------------------------------------

const HitList = itemList(MemorySearchHit);

async function stepRecall(cli: CliContext, args: string[]): Promise<void> {
  const f = subFlags(cli, 'step recall');
  const memType = f.string('type', '', 'memory type: exact, a trailing .* prefix, or *');
  const tags = f.string('tags', '', 'comma-separated tags');
  const limit = f.int('limit', 20, 'max results (1..200)');
  const anyMatch = f.bool('any', false, 'ranked any-term match instead of every-word');
  const rest = parseCommandArgs(f, args);
  const q = gostd.trimSpace(rest.join(' '));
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

const StepMemoryDoc: GoType<{ meta?: unknown; content?: string }> = go.struct('cli.stepMemoryDoc', () => [go.field('meta', go.raw), go.field('content', go.string)]);

/** ctx.stepReadMemory: one memory of the step's project through its call — the metadata's raw JSON and the body. */
async function stepReadMemory(cli: CliContext, id: string): Promise<{ meta: Buffer; body: Buffer }> {
  const raw = await call(cli, 'memory.show', { id });
  let doc: { meta?: unknown; content?: string } | undefined;
  try {
    doc = decode(StepMemoryDoc, raw.toString('utf8'));
  } catch {
    doc = undefined;
  }
  if (!doc || !(doc.meta instanceof GoRawJSON) || doc.meta.text.length === 0) throw new Error('step memory show: the daemon\'s answer is unreadable');
  return { meta: Buffer.from(doc.meta.text, 'utf8'), body: Buffer.from(doc.content ?? '', 'utf8') };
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
    t = gostd.trimSpace(t);
    if (t !== '') (tagList ??= []).push(t);
  }
  const t = gostd.trimSpace(title.value);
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
      const relations = new StringList();
      f.var(relations, 'relation', 'KIND:ID — an edge from work item ID (an id, a slug or key:<K>) to the ticket, written with its create (repeatable)');
      parseCommandArgs(f, rest);
      const body = readAtArg(cli, 'step hub file --content', content.value, true);
      a = { key: key.value, lane: lane.value, goal: goal.value, content: body, priority: priority.value, labels: listOrNull(labels) };
      if (relations.items.length > 0) {
        // KIND is up to the first colon; the station checks both halves
        a.relations = relations.items.map((r) => {
          const i = r.indexOf(':');
          return { kind: i < 0 ? r : r.slice(0, i), from: i < 0 ? '' : r.slice(i + 1).trim() };
        });
      }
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
        if (i < 0 || i === 0) throw new Error(`step hub attrs: --if ${gostd.goQuote(c)} is not <path>=<value>`);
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
      throw new Error(`step hub: unknown verb ${gostd.goQuote(verb)} (get, list, file, attrs, wrap-attrs, batch)`);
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

/**
 * readAtArg: @file reads the file (relative to the cwd), "-" reads stdin
 * (at most 1 MiB), anything else is the text itself when inline is
 * allowed. The text is a Go string (an invalid byte stays one byte).
 */
export function readAtArg(cli: Pick<CliContext, 'stdin' | 'cwd'>, what: string, v: string, inline: boolean): string {
  if (v === '-') return gostd.decodeGoString(cli.stdin.readAll().subarray(0, 1 << 20));
  if (v.startsWith('@')) {
    const path = v.slice(1);
    try {
      return gostd.decodeGoString(readFileSync(isAbsolute(path) ? path : gostd.join(cli.cwd, path)));
    } catch (e) {
      throw new Error(`${what}: ${gostd.readFileError(path, e).message}`, { cause: e });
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

// ---- note ------------------------------------------------------------------

const NoteAnswer: GoType<api.RunNote> = api.RunNote;

/** One note as a line: id, kind, state, title. */
function noteLine(n: api.RunNote): string {
  return `${n.id}  ${n.kind}  ${n.state}  ${n.title}\n`;
}

/**
 * `pf step note --wi <id>` outside a step: a run note of a work item a session claim of this host holds (`pf submit
 * --session`), written through the same AIHub route a step's note takes; the station stamps the time. The wrap marks
 * the notes, so there is no mark here.
 */
async function sessionNote(cli: CliContext, args: string[]): Promise<void> {
  const list = args[0] === 'list';
  const f = subFlags(cli, list ? 'step note list' : 'step note');
  const wi = f.string('wi', '', 'the work item your session claimed (pf submit --session)');
  if (list) {
    if (parseCommandArgs(f, args.slice(1)).length > 0) throw new Error('step note list: takes no argument but --wi');
    if (wi.value === '') throw new Error('step note list: outside a step, --wi <id> names the work item your session claimed');
    cli.bindRef(wi.value);
    const raw = await d.sessionNotes(await cli.engine(), wi.value);
    finishAs(cli, raw, api.RunNotesList, (l) => {
      if ((l.notes ?? []).length === 0) cli.stdout.write('no notes\n');
      for (const n of l.notes ?? []) cli.stdout.write(noteLine(n));
    });
    return;
  }
  if (args[0] === 'mark') throw new Error('step note mark: a step\'s own move; a session claim\'s notes are marked when pf wrap closes it');
  const kind = f.string('kind', '', 'decision | question | notice | out-of-scope | risk (自行决定 | 待确认 | 注意点 | 范围外 | 风险)');
  const title = f.string('title', '', 'one line: what you chose, doubted or noticed');
  const evidence = new StringList();
  f.var(evidence, 'evidence', 'what backs it: a command and its exit code, a file:line (repeatable)');
  const rest = parseCommandArgs(f, args);
  if (wi.value === '') throw new Error(`step: runs inside a workflow step only (${stepMarkerEnv} and ${stepDaemonIDEnv} are not set) — or, for pf step note, with --wi <id> naming a work item your session claimed (pf submit --session)`);
  let body = '';
  if (rest.length === 1 && (rest[0] === '-' || rest[0]!.startsWith('@'))) body = readAtArg(cli, 'step note', rest[0]!, true);
  else if (rest.length >= 1) body = rest.join(' ');
  if (kind.value === '') throw new Error('step note: --kind is required (decision, question, notice, out-of-scope, risk)');
  cli.bindRef(wi.value);
  const raw = await d.sessionNote(await cli.engine(), wi.value, { kind: kind.value, title: title.value, body, evidence: evidence.items.join('\n') });
  finishAs(cli, raw, NoteAnswer, (n) => cli.stdout.write(`noted ${n.id} (${n.kind}) on ${wi.value}\n`));
}

/**
 * `pf step note`: a note of the step's own work item (the daemon fills in the work item and the time), its list, and
 * the wrap's mark on one. The kind and the mark also take their Chinese names.
 */
async function stepNote(cli: CliContext, args: string[]): Promise<void> {
  if (args[0] === 'list') {
    const f = subFlags(cli, 'step note list');
    if (parseCommandArgs(f, args.slice(1)).length > 0) throw new Error('step note list: takes no argument (the work item is your own)');
    const raw = await call(cli, 'note.list', {});
    finishAs(cli, raw, api.RunNotesList, (l) => {
      if ((l.notes ?? []).length === 0) cli.stdout.write('no notes\n');
      for (const n of l.notes ?? []) cli.stdout.write(noteLine(n));
    });
    return;
  }
  if (args[0] === 'mark') {
    const f = subFlags(cli, 'step note mark');
    const as = f.string('as', '', 'handled | pending | follow-up | dropped (已处理 | 待确认 | 尾巴 | 不处理)');
    const reason = f.string('reason', '', 'one line: why');
    const pos = parseCommandArgs(f, args.slice(1));
    if (pos.length !== 1) throw new Error('step note mark: expected exactly one note id (`pf step note list` shows them)');
    const raw = await call(cli, 'note.mark', { id: pos[0], state: as.value, reason: reason.value });
    finishAs(cli, raw, NoteAnswer, (n) => cli.stdout.write(`marked ${n.id} ${n.state}\n`));
    return;
  }
  const f = subFlags(cli, 'step note');
  const kind = f.string('kind', '', 'decision | question | notice | out-of-scope | risk (自行决定 | 待确认 | 注意点 | 范围外 | 风险)');
  const title = f.string('title', '', 'one line: what you chose, doubted or noticed');
  const evidence = new StringList();
  f.var(evidence, 'evidence', 'what backs it: a command and its exit code, a file:line (repeatable)');
  const rest = parseCommandArgs(f, args);
  let body = '';
  if (rest.length === 1 && (rest[0] === '-' || rest[0]!.startsWith('@'))) body = readAtArg(cli, 'step note', rest[0]!, true);
  else if (rest.length >= 1) body = rest.join(' ');
  if (kind.value === '') throw new Error('step note: --kind is required (decision, question, notice, out-of-scope, risk)');
  const raw = await call(cli, 'note.add', { kind: kind.value, title: title.value, body, evidence: evidence.items.join('\n') });
  finishAs(cli, raw, NoteAnswer, (n) => cli.stdout.write(`noted ${n.id} (${n.kind}) — go on with your work\n`));
}

// ---- followup --------------------------------------------------------------

const FollowupAnswer: GoType<{ followup?: api.Followup; created?: boolean; linked?: boolean; encode_check?: string }> = go.struct('cli.stepFollowup', () => [
  go.field('followup', api.Followup),
  go.field('created', go.bool),
  go.field('linked', go.bool),
  go.field('encode_check', go.string, 'omitempty'),
]);

/** One ledger item as a line: id, state, times seen, title. */
function followupLine(f: api.Followup): string {
  return `${f.id}  ${f.state}  seen ${f.occurrences}  ${f.title}\n`;
}

/**
 * `pf step followup`: the wrap step's report of one item its work item leaves for later (the daemon fills in the work
 * item; another step is refused), and the project's ledger to judge a recurrence against.
 */
async function stepFollowup(cli: CliContext, args: string[]): Promise<void> {
  if (args[0] === 'list') {
    const f = subFlags(cli, 'step followup list');
    const mine = f.bool('mine', false, "only the items this work item reported");
    const state = f.string('state', 'all', 'unclaimed | claimed | dismissed | all');
    const area = f.string('area', '', 'only this area');
    if (parseCommandArgs(f, args.slice(1)).length > 0) throw new Error('step followup list: takes no argument (the project is your own)');
    const raw = await call(cli, 'followup.list', { mine: mine.value, state: state.value, area: area.value });
    finishAs(cli, raw, api.FollowupsList, (l) => {
      if ((l.followups ?? []).length === 0) cli.stdout.write('no follow-up\n');
      for (const x of l.followups ?? []) cli.stdout.write(followupLine(x));
    });
    return;
  }
  const f = subFlags(cli, 'step followup');
  const title = f.string('title', '', 'one line: the item, as the delivery leaves it');
  const area = f.string('area', '', 'the component or area it belongs to');
  const severity = f.string('severity', '', "its source's own rating (default unrated)");
  const note = f.string('note', '', 'the run note it came from');
  const recurs = f.string('recurs', '', 'an existing item (pf step followup list) you judge it the same as');
  const rest = parseCommandArgs(f, args);
  let body = '';
  if (rest.length === 1 && (rest[0] === '-' || rest[0]!.startsWith('@'))) body = readAtArg(cli, 'step followup', rest[0]!, true);
  else if (rest.length >= 1) body = rest.join(' ');
  if (title.value === '') throw new Error('step followup: --title is required');
  const raw = await call(cli, 'followup.add', { title: title.value, body, area: area.value, severity: severity.value, note: note.value, recurs: recurs.value });
  finishAs(cli, raw, FollowupAnswer, (a) => {
    const x = a.followup!;
    const what = a.created ? 'reported' : a.linked ? 'already in the ledger, now seen again' : 'already reported';
    cli.stdout.write(`${what}: ${x.id} (seen ${x.occurrences})\n`);
    if (a.encode_check) cli.stdout.write(`seen more than once: ${a.encode_check} was filed to encode it as a check\n`);
  });
}
