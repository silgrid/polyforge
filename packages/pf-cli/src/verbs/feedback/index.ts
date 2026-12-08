// verbs/feedback — `pf feedback preview|send|list`: a report to the harness maintainers' feedback intake, which the
// user sees before it leaves, kept in the local outbox until the intake accepted it.

import { readFileSync } from 'node:fs';
import type * as fbt from '@polyforge/pf-core/feedback';
import { ExitStatus, type Verb } from '../../kernel/command.ts';
import type { CliContext } from '../../kernel/context.ts';
import type { FlagSet } from '../../kernel/flag.ts';
import { parseCommandArgs, StringList, subFlags } from '../../kernel/flag.ts';
import type { OpContext } from '../../kernel/op.ts';
import { EndpointEnv, feedbackDir, list, preview, resolveEndpoint, send, type ListResult, type SendResult } from './ops.ts';

export { builtinEndpoint, EndpointEnv, feedbackDir, list, preview, resolveEndpoint, send, type ListResult, type ListRow, type PreviewInput, type SendResult } from './ops.ts';

const usage =
  'pf feedback preview [--wi WI] [--step S] [--log FILE]... [--include chat,code] [--error-code CODE] [--kind bug|suggestion] [--client-version V]\n' +
  'pf feedback send --from FILE|- [--screenshot FILE] [--endpoint URL]\n' +
  'pf feedback list\n\n' +
  'A report for the harness maintainers. preview prints a draft (JSON): the\n' +
  'versions, the system and container engine, with --wi that work item\'s state,\n' +
  'steps and recent events, with --log the last 200 lines (32 KB at most) of\n' +
  'each file. The step agent conversation (--include chat, needs --wi; --step\n' +
  'picks the step) and the code changes in the current directory (--include\n' +
  'code: git diff HEAD) are left out unless asked for. Show the draft to the\n' +
  'user, fill in "summary" (what happened) and "expected", delete any item or\n' +
  'set its "keep" to false, then hand it to send.\n\n' +
  'send checks the draft for secret-shaped text (a hit refuses CORE-422 naming\n' +
  'the item; nothing is stored), keeps the report in the outbox under the data\n' +
  'dir (feedback/outbox) and sends it, signed by this install\'s own feedback\n' +
  'key. When the intake cannot be reached or is closed the report stays queued\n' +
  'and the station resends it (after 5, 10, 20, 40, then every 60 minutes);\n' +
  'one the intake refuses for good moves to feedback/rejected and send fails.\n' +
  '--screenshot attaches a PNG or JPEG of at most 1 MB.\n\n' +
  'list shows every report of this install: queued, rejected, and the sent\n' +
  'ones with the state the intake reports now (received, fixing, fixed — with\n' +
  'the release when known — or wontfix with its reason).\n\n' +
  `The intake is --endpoint, else ${EndpointEnv}, else the one this build carries.\n` +
  'Not available inside a workflow step or a task agent.';

async function opContextOrNull(cli: CliContext): Promise<{ ctx: OpContext | null; err: Error | null }> {
  try {
    return { ctx: await cli.opContext(), err: null };
  } catch (err) {
    return { ctx: null, err: err as Error };
  }
}

// A copy of the body is an ArrayBuffer-backed view, the body type the DOM's fetch typing also accepts (the page's
// typecheck reads this file through the service).
const fetchFn: fbt.Fetch = (url, init) => fetch(url, { ...init, body: init.body?.slice() });

function readInput(cli: CliContext, from: string): string {
  if (from === '-') return cli.stdin.readAll().toString('utf8');
  return readFileSync(from, 'utf8');
}

const feedbackVerb: Verb = {
  usage,
  setup() {},
  async run(cli, _fs: FlagSet, args) {
    const action = args[0] ?? '';
    if (action === 'preview') return runPreview(cli, args.slice(1));
    if (action === 'send') return runSend(cli, args.slice(1));
    if (action === 'list') return runList(cli, args.slice(1));
    throw new Error(action === '' ? 'feedback: expected preview, send or list' : `feedback: unknown action ${JSON.stringify(action)} (expected preview, send or list)`);
  },
};

async function runPreview(cli: CliContext, args: readonly string[]): Promise<void> {
  const f = subFlags(cli, 'feedback preview');
  const wi = f.string('wi', '', 'the work item the report is about (id or <project>#<seq>)');
  const step = f.string('step', '', 'the step whose conversation --include chat takes (default: the current one)');
  const logs = new StringList();
  f.var(logs, 'log', 'a log file whose tail to attach (repeatable)');
  const include = f.string('include', '', 'chat and/or code, comma separated (left out by default)');
  const errorCode = f.string('error-code', '', 'the error code the report is about (with the pf version it merges repeats)');
  const kind = f.string('kind', 'bug', 'bug or suggestion');
  const clientVersion = f.string('client-version', '', 'the desktop or phone app version, when the report comes from it');
  const rest = parseCommandArgs(f, args);
  if (rest.length !== 0) throw new Error(`feedback preview: unexpected arguments [${rest.join(' ')}]`);
  if (kind.value !== 'bug' && kind.value !== 'suggestion') throw new Error(`feedback preview: --kind ${JSON.stringify(kind.value)}: bug or suggestion`);
  if (wi.value !== '') cli.bindRef(wi.value);
  const { ctx, err } = await opContextOrNull(cli);
  const draft = await preview(ctx, cli.cfg.daemon.containerEngine, {
    wi: wi.value, step: step.value, include: include.value.split(',').map((s) => s.trim()).filter((s) => s !== ''),
    logs: logs.items, errorCode: errorCode.value, kind: kind.value, clientVersion: clientVersion.value,
  }, cli.env, cli.cwd, err);
  cli.stdout.write((cli.json ? JSON.stringify(draft) : JSON.stringify(draft, null, 2)) + '\n');
}

function renderSend(cli: CliContext, r: SendResult): void {
  if (cli.json) {
    cli.stdout.write(JSON.stringify(r) + '\n');
    return;
  }
  if (r.state === 'sent') {
    cli.stdout.write(`feedback ${r.id} sent: ${r.merged ? `added to the earlier report ${r.work_item_slug}` : `filed as ${r.work_item_slug}`}\n`);
  } else if (r.state === 'queued') {
    const why = r.endpoint === '' ? 'no feedback endpoint is configured' : r.error ?? 'not tried yet';
    cli.stdout.write(`feedback ${r.id} kept in the outbox (${why}); the station resends it, pf feedback list shows it\n`);
  } else {
    cli.stderr.write(`pf: feedback ${r.id} refused by the intake: ${r.error ?? ''} (kept in feedback/rejected)\n`);
  }
}

async function runSend(cli: CliContext, args: readonly string[]): Promise<void> {
  const f = subFlags(cli, 'feedback send');
  const from = f.string('from', '', 'the reviewed draft: a file, or - for stdin');
  const shot = f.string('screenshot', '', 'a PNG or JPEG to attach (1 MB at most)');
  const endpoint = f.string('endpoint', '', `the feedback intake (an AIHub URL; default ${EndpointEnv}, else the build's)`);
  const rest = parseCommandArgs(f, args);
  if (rest.length !== 0) throw new Error(`feedback send: unexpected arguments [${rest.join(' ')}]`);
  if (from.value === '') throw new Error('feedback send: --from FILE (or - for stdin) is required: the draft pf feedback preview printed, after the user reviewed it');
  let draft: fbt.Draft;
  try {
    draft = JSON.parse(readInput(cli, from.value)) as fbt.Draft;
  } catch (err) {
    throw new Error(`feedback send: the draft is not readable JSON: ${(err as Error).message}`);
  }
  const screenshot = shot.value === '' ? null : readFileSync(shot.value);
  const r = await send(feedbackDir(cli.env), draft, { endpoint: resolveEndpoint(endpoint.value, cli.env), screenshot, fetch: fetchFn, now: cli.now });
  renderSend(cli, r);
  if (r.state === 'rejected') throw new ExitStatus(1);
}

function short(s: string, n: number): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? one.slice(0, n - 1) + '…' : one;
}

function renderList(cli: CliContext, r: ListResult): void {
  if (cli.json) {
    cli.stdout.write(JSON.stringify(r) + '\n');
    return;
  }
  for (const u of r.unreachable) cli.stderr.write(`pf: feedback list: could not ask ${u}\n`);
  if (r.reports.length === 0) {
    cli.stdout.write('no feedback sent from this install\n');
    return;
  }
  const rows = r.reports.map((x) => {
    let note = x.work_item_slug ?? '';
    if (x.state === 'fixed' && x.fixed_in) note += ` fixed in ${x.fixed_in}`;
    if (x.state === 'wontfix' && x.reason) note += ` ${x.reason}`;
    if (x.state === 'queued' || x.state === 'rejected') note = x.error ?? '';
    return [x.id.slice(0, 8), x.created_at.slice(0, 16).replace('T', ' '), x.state, short(x.summary, 40), short(note.trim(), 60)];
  });
  const head = ['ID', 'CREATED', 'STATE', 'SUMMARY', 'NOTE'];
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i]!.length)));
  for (const row of [head, ...rows]) cli.stdout.write(row.map((c, i) => (i === row.length - 1 ? c : c.padEnd(w[i]!))).join('  ').trimEnd() + '\n');
}

async function runList(cli: CliContext, args: readonly string[]): Promise<void> {
  const f = subFlags(cli, 'feedback list');
  const rest = parseCommandArgs(f, args);
  if (rest.length !== 0) throw new Error(`feedback list: unexpected arguments [${rest.join(' ')}]`);
  renderList(cli, await list(feedbackDir(cli.env), { fetch: fetchFn }));
}

/** The kernel's table entry: src/verbs/<dir>/index.ts exports `verbs` keyed by verb name. */
export const verbs: Record<string, Verb> = { feedback: feedbackVerb };
