// verbs/feedback — `pf feedback preview|issue`: a report to the harness maintainers as a public GitHub issue. The user
// sees the draft first; issue prints a prefilled new-issue link the user opens and submits with their own account, and
// issue --submit files it with the host's gh instead.

import { readFileSync } from 'node:fs';
import { feedback, issue, preview, submit, type IssueResult, type SubmitResult } from '@polyforge/host';
import type { Verb } from '../../kernel/command.ts';
import type { CliContext } from '../../kernel/context.ts';
import type { FlagSet } from '../../kernel/flag.ts';
import { parseCommandArgs, StringList, subFlags } from '../../kernel/flag.ts';
import type { OpContext } from '@polyforge/execution';

const usage =
  'pf feedback preview [--wi WI] [--step S] [--log FILE]... [--include chat,code] [--error-code CODE] [--kind bug|suggestion] [--client-version V]\n' +
  'pf feedback issue --from FILE|- [--submit]\n\n' +
  'A report for the harness maintainers, filed as a public GitHub issue with\n' +
  'the user\'s account. preview prints a draft (JSON): the versions, the system\n' +
  'and container engine, with --wi that work item\'s state, steps and recent\n' +
  'events, with --log the last 200 lines (32 KB at most) of each file. The step\n' +
  'agent conversation (--include chat, needs --wi; --step picks the step) and\n' +
  'the code changes in the current directory (--include code: git diff HEAD) are\n' +
  'left out unless asked for. Show the draft to the user, fill in "summary" (what\n' +
  'happened) and "expected", delete any item or set its "keep" to false, then\n' +
  'hand it to issue.\n\n' +
  'issue checks the draft for secret-shaped text (a hit refuses CORE-422 naming\n' +
  'the item) and prints a link to a prefilled new GitHub issue. Without --submit\n' +
  'nothing is sent: the user opens the link and submits it with their own GitHub\n' +
  'account, and the issue is public. A body too long for the link is cut; the\n' +
  'rest is printed below the link, to paste into the issue. A screenshot can be\n' +
  'pasted on the GitHub page.\n\n' +
  'With --submit, issue files the whole report itself, with the GitHub account\n' +
  'gh is signed in to on this host, and prints "Submitted: <issue link>". Run it\n' +
  'only after the user read the draft and agreed. When gh is missing, not signed\n' +
  'in or fails, it prints "Not submitted: <reason>" and then the link as above.\n\n' +
  `Your issues: ${feedback.MY_ISSUES_URL}\n` +
  'Not available inside a workflow step or a task agent, nor to the butler.';

async function opContextOrNull(cli: CliContext): Promise<{ ctx: OpContext | null; err: Error | null }> {
  try {
    return { ctx: await cli.opContext(), err: null };
  } catch (err) {
    return { ctx: null, err: err as Error };
  }
}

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
    if (action === 'issue') return runIssue(cli, args.slice(1));
    throw new Error(action === '' ? 'feedback: expected preview or issue' : `feedback: unknown action ${JSON.stringify(action)} (expected preview or issue)`);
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
  const draft = await preview(cli.previewSource(ctx), cli.host.container_engine, {
    wi: wi.value, step: step.value, include: include.value.split(',').map((s) => s.trim()).filter((s) => s !== ''),
    logs: logs.items, errorCode: errorCode.value, kind: kind.value, clientVersion: clientVersion.value,
  }, cli.env, cli.cwd, err, cli.version);
  cli.stdout.write((cli.json ? JSON.stringify(draft) : JSON.stringify(draft, null, 2)) + '\n');
}

function renderIssue(cli: CliContext, r: IssueResult | SubmitResult): void {
  if (cli.json) {
    cli.stdout.write(JSON.stringify(r) + '\n');
    return;
  }
  if ('submitted' in r) {
    cli.stdout.write(r.submitted ? `Submitted: ${r.url}\n` : `Not submitted: ${r.reason}\n`);
    if (r.submitted) return;
  }
  cli.stdout.write(`${r.url}\n\nThis will be published on GitHub, publicly: open the link in a browser, check it and submit.\n`);
  if (r.rest !== '') {
    cli.stdout.write('The report did not fit in the link. Copy everything below this line and paste it at the end of the issue:\n\n');
    cli.stdout.write(r.rest.endsWith('\n') ? r.rest : r.rest + '\n');
  }
}

async function runIssue(cli: CliContext, args: readonly string[]): Promise<void> {
  const f = subFlags(cli, 'feedback issue');
  const from = f.string('from', '', 'the reviewed draft: a file, or - for stdin');
  const send = f.bool('submit', false, 'file the issue with the gh signed in on this host (the user has agreed to the draft)');
  const rest = parseCommandArgs(f, args);
  if (rest.length !== 0) throw new Error(`feedback issue: unexpected arguments [${rest.join(' ')}]`);
  if (from.value === '') throw new Error('feedback issue: --from FILE (or - for stdin) is required: the draft pf feedback preview printed, after the user reviewed it');
  let draft: feedback.Draft;
  try {
    draft = JSON.parse(readInput(cli, from.value)) as feedback.Draft;
  } catch (err) {
    throw new Error(`feedback issue: the draft is not readable JSON: ${(err as Error).message}`);
  }
  renderIssue(cli, send.value ? await submit(draft, cli.env) : issue(draft));
}

/** The kernel's table entry: src/verbs/<dir>/index.ts exports `verbs` keyed by verb name. */
export const verbs: Record<string, Verb> = { feedback: feedbackVerb };
