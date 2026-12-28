// The `pf <verb>` table. A row holds what `pf help`, the step and task refusals and the config pre-load need before the
// verb runs; the rest is in src/verbs/<dir>/index.ts (`verbs`, keyed by verb name), loaded only when that verb runs.

import type { CliContext } from './context.ts';
import { type FlagSet, type Writer } from './flag.ts';
import { diagnosticString } from '@polyforge/kernel';
import { verbModules } from './verbs-index.ts';

/** Help groups, in print order; '' = dispatchable but not listed. */
export type Group = 'data' | 'exec' | 'mgmt' | 'diag' | 'process' | '';
export const GroupData: Group = 'data';
export const GroupExec: Group = 'exec';
export const GroupMgmt: Group = 'mgmt';
export const GroupDiag: Group = 'diag';
export const GroupProcess: Group = 'process';

export interface Verb {
  usage: string;
  /** A set left without flags hands the tail over verbatim. */
  setup(fs: FlagSet): void;
  /**
   * pos are the positionals parseCommandArgs left. The kernel renders a throw: a PfError as "pf: CODE: detail" (the
   * envelope under --json), exit 2 for a 5xx code, else 1; any other Error as "pf: <message>", exit 1.
   */
  run(cli: CliContext, fs: FlagSet, pos: string[]): Promise<void>;
}

export interface Command {
  name: string;
  group: Group;
  summary: string;
  /** the verb loads its config itself: run skips the shared pre-load */
  noConfigLoad: boolean;
  load(): Promise<Verb>;
}

/** A verb that ran a command of its own ends with that command's exit status: the kernel answers the code and renders nothing. */
export class ExitStatus extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`exit status ${code}`);
    this.code = code;
  }
}

export class VerbMissingError extends Error {
  constructor(name: string, options?: ErrorOptions) {
    super(`${name}: not in this build of the TS pf yet`, options);
    this.name = 'VerbMissingError';
  }
}

/** False when the module itself threw. */
function moduleMissing(e: unknown, dir: string): boolean {
  const err = e as { code?: string; message?: string };
  if (err?.code === 'ERR_MODULE_NOT_FOUND') return String(err.message ?? '').includes(`/verbs/${dir}/`);
  // esbuild's glob-import table: "Module not found in bundle: ../verbs/<dir>/index.ts"
  return /not found in bundle/i.test(String(err?.message ?? '')) && String(err.message).includes(`/verbs/${dir}/`);
}

async function loadVerb(dir: string, name: string): Promise<Verb> {
  let m: { verbs?: Record<string, Verb> };
  try {
    const bundled = verbModules?.[dir];
    // from source: the module by computed path (a variable keeps bundlers from resolving it)
    const spec = '../verbs/' + dir + '/index.ts';
    m = (await (bundled ? bundled() : import(spec))) as { verbs?: Record<string, Verb> };
  } catch (e) {
    if (moduleMissing(e, dir)) throw new VerbMissingError(name, { cause: e });
    throw e;
  }
  const v = m.verbs?.[name];
  if (!v) throw new VerbMissingError(name);
  return v;
}

function row(name: string, group: Group, dir: string, summary: string, noConfigLoad = false): Command {
  return { name, group, summary, noConfigLoad, load: () => loadVerb(dir, name) };
}

function own(name: string, group: Group, summary: string, noConfigLoad: boolean, verb: () => Promise<Verb>): Command {
  return { name, group, summary, noConfigLoad, load: verb };
}

export const commands: readonly Command[] = [
  row('file', GroupData, 'file', 'Create, edit, show or comment on a work item; manage its dependencies'),
  row('queue', GroupData, 'queue', 'List work items / show the ready queue'),
  row('cancel', GroupData, 'queue', 'Cancel (abandon) a queued/paused/blocked work item'),
  row('recall', GroupData, 'queue', 'Search project memories (or browse them, with no query)'),
  row('remember', GroupData, 'queue', 'Store a project memory (the write face of `recall`)'),
  row('memory', GroupData, 'queue', 'Show one stored memory (metadata + body, by id), or redact one'),
  row('fleet', GroupData, 'fleet', "The fleet as AIHub sees it, read only: every reporting host's running jobs, steps, models and slots (pf watch --host for this host)"),
  row('feedback', GroupData, 'feedback', 'Report a problem or a suggestion to the harness maintainers: preview the draft, then print a prefilled GitHub issue link to submit'),
  row('submit', GroupExec, 'exec', 'Submit a WI for execution on this machine (claim)'),
  row('answer', GroupExec, 'exec', "Speak to a WI's current step agent: interject, or continue a parked or paused WI with your words (the one way to talk to a running WI; a person's, not a butler's)"),
  row('pause', GroupExec, 'exec', 'Pause a running work item, or pause host admissions with --host'),
  row('resume', GroupExec, 'exec', 'Resume a work item, or reopen host admissions with --host'),
  row('run', GroupExec, 'run', 'Inspect a run and dispatch execution tools'),
  row('wrap', GroupExec, 'exec', "Wrap a running WI, one with no bundle or one parked on another host, as done (to abandon a parked WI use pf cancel)"),
  row('override', GroupExec, 'exec', "View a work item's per-step overlay and each parameter's final value and source, or change one step's models, skip switch or parameter. Models take effect on the step's next dispatch, even if it is running or has run."),
  row('ops', GroupExec, 'exec', 'Manage project environments or force-end a stuck session'),
  row('watch', GroupExec, 'watch', "Watch host status, events, a work item snapshot or a step agent's conversation"),
  row('task', GroupExec, 'exec', "The one-shot task agents over a project's workspace (list, show, cancel)"),
  row('step', GroupExec, 'step', "Hand off, run commands, plan checks, access memories and the hub, record notes and follow-ups or deploy an environment"),
  row('msg', GroupData, 'msg', 'User-to-user messages: direct and group conversations with permanent, server-owned history'),
  row('agent', GroupData, 'msg', 'Local agents: this identity, the visible directory and one member'),
  row('doctor', GroupDiag, 'doctor', "Check this daemon's health: config, workspace mapping and layout, connectivity, harness setup", true),
  own('version', GroupDiag, 'Print the build version of this pf binary', true, async () => (await import('./version.ts')).versionVerb),
  row('workflows', GroupMgmt, 'workflows', 'List, show and validate workflow lanes', true),
  own('aihub', GroupProcess, 'Run the aihub server on the service host (main.go intercepts `pf aihub` before CLI dispatch; this verb serves `pf help aihub` only)', false, async () => (await import('./aihub.ts')).aihubVerb),
];

export function lookupCommand(name: string, table: readonly Command[] = commands): Command | undefined {
  return table.find((c) => c.name === name);
}

/** In print order. */
const helpGroups: readonly { id: Group; title: string }[] = [
  { id: GroupData, title: "Data-plane verbs (via the daemon to the Cell's aihub):" },
  { id: GroupExec, title: 'Execution-plane verbs (local daemon UDS face):' },
  { id: GroupMgmt, title: 'Workflows:' },
  { id: GroupDiag, title: 'Diagnostics:' },
  { id: GroupProcess, title: 'Process:' },
];

const pad14 = (s: string): string => s + ' '.repeat(Math.max(0, 14 - [...s].length));

export function printUsage(w: Writer, table: readonly Command[] = commands): void {
  let b = 'pf — polyforge client CLI\n\n';
  for (const g of helpGroups) {
    b += g.title + '\n';
    for (const c of table) if (c.group === g.id) b += `  ${pad14(c.name)} ${c.summary}\n`;
  }
  b += 'Topics (pf help <topic>):\n';
  b += `  ${pad14(helpTopicExtensions)} where each user extension point is documented (docs/extending.md)\n`;
  b += '\n';
  b += 'Global flags (before the command):\n';
  b += '  --json          machine-readable output (server JSON as-is)\n';
  b += '  --config PATH   config file (default ~/.config/polyforge/config.toml)\n';
  b += '  --socket PATH   daemon unix socket (env PF_DAEMON_SOCKET)\n';
  b += '  --user ID       caller identity (env PF_USER_ID)\n';
  b += '  --profile NAME  the Cell a Cell-scoped command targets (env PF_PROFILE; else cwd match; else default)\n';
  b += '  --version      print version and exit\n';
  w.write(b);
}

export async function printCommandUsage(w: Writer, name: string, table: readonly Command[] = commands): Promise<number> {
  const cmd = lookupCommand(name, table);
  if (!cmd) {
    w.write(`pf: unknown command ${diagnosticString(name)}\n`);
    return 2;
  }
  const verb = await cmd.load();
  w.write(`usage: ${verb.usage}\n\n${cmd.summary}\n`);
  return 0;
}

export const helpTopicExtensions = 'extensions';

/** Doctor's config failure details carry it. */
export const extensionsPointer = 'shapes: docs/extending.md (pf help extensions)';

/** Each names its subsection of docs/extending.md. */
const extensionPoints: readonly [string, string][] = [
  ['repos/<repo>/AGENTS.md (else CLAUDE.md)', 'Per-repo rules'],
  ['docs/agents/ area notes', 'Area notes'],
  ['projects/<hub>/<project>.json workflows.<lane>.step.<id> models, params, skip', 'Model candidates'],
  ['harnessFacts (packages/contract/src/candidate.ts)', 'Harness facts and lookup'],
  ['config.toml [host] default_models', 'Host default chain'],
  ['projects/<hub>/<project>.json memory_policy', 'Memory policy'],
  ['config.toml [workspace."<path>".project.<p>] hub', 'Workspace mapping'],
  ['config.toml [host]', 'Daemon knobs'],
  ['config.toml [host] claude_bin, packages/host/src/agy-install.ts', 'Harness installations and Step rules'],
  ['custom-workflows/<lane>/LANE.md, steps/<id>.md', 'Custom workflow bundles'],
];

export function printExtensions(w: Writer): void {
  let b = 'Extension points — each documented in one docs/extending.md subsection:\n';
  for (const [what, section] of extensionPoints) b += `  ${what + ' '.repeat(Math.max(0, 54 - [...what].length))} docs/extending.md › ${section}\n`;
  b += 'Daily-use guide: docs/user-guide.md\n';
  b += 'Read them at https://github.com/silgrid/polyforge/tree/main/docs — a host carries no docs/\n';
  w.write(b);
}
