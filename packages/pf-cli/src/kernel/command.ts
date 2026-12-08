// command.ts — the `pf <verb>` table (polyforge#286 dev.29 C0; Go:
// internal/polyforge/cli/cli.go Command, commands, help groups, printUsage,
// printCommandUsage, printExtensions).
//
// The kernel owns each verb's row: name, help group, summary and whether
// it loads the config itself (NoConfigLoad) — what `pf help`, the step and
// task refusals and the config pre-load need before the verb runs. The
// verb's own module supplies the rest (its Verb: usage, flags, run) and is
// loaded only when that verb runs: src/verbs/<dir>/index.ts exports
// `verbs: Record<string, Verb>` keyed by verb name.

import type { CliContext } from './context.ts';
import { type FlagSet, type Writer } from './flag.ts';
import { goQuote } from '@polyforge/pf-core/gostd';
import { verbModules } from './verbs-index.ts';

/** Help groups (Go: Command.Group), in print order; '' = dispatchable but not listed. */
export type Group = 'data' | 'exec' | 'mgmt' | 'diag' | 'process' | '';
export const GroupData: Group = 'data';
export const GroupExec: Group = 'exec';
export const GroupMgmt: Group = 'mgmt';
export const GroupDiag: Group = 'diag';
export const GroupProcess: Group = 'process';

/** What a verb module supplies for one verb (Go: Command.Usage, Setup, Run). */
export interface Verb {
  /** `pf help <verb>`'s usage text (Go: Command.Usage) */
  usage: string;
  /** defines the verb's own flags on its set "pf <verb>" (Go: Setup); a set left without flags hands the tail over verbatim */
  setup(fs: FlagSet): void;
  /**
   * The verb (Go: Run): pos are the positionals parseCommandArgs left.
   * Parse → op (OpContext from cli.opContext()) → render. A throw is
   * rendered by the kernel: a PfError as "pf: CODE: detail" (the envelope
   * under --json), exit 2 for a 5xx code, else 1; any other Error as
   * "pf: <message>", exit 1.
   */
  run(cli: CliContext, fs: FlagSet, pos: string[]): Promise<void>;
}

/** One row of the verb table. */
export interface Command {
  name: string;
  group: Group;
  summary: string;
  /** the verb loads its config itself (Go: NoConfigLoad): Run skips the shared pre-load */
  noConfigLoad: boolean;
  /** loads the verb's module and answers its Verb */
  load(): Promise<Verb>;
}

/**
 * ExitStatus: a verb that ran a command of its own ends with that command's exit status (what it had to say is
 * already written): run answers the code and renders nothing.
 */
export class ExitStatus extends Error {
  readonly code: number;
  constructor(code: number) {
    super(`exit status ${code}`);
    this.code = code;
  }
}

/** Thrown by Command.load when the verb's module is not in this build (a lane not landed yet). */
export class VerbMissingError extends Error {
  constructor(name: string, options?: ErrorOptions) {
    super(`${name}: not in this build of the TS pf yet`, options);
    this.name = 'VerbMissingError';
  }
}

/** True when an import failed because the module is not there (not when the module itself threw). */
function moduleMissing(e: unknown, dir: string): boolean {
  const err = e as { code?: string; message?: string };
  if (err?.code === 'ERR_MODULE_NOT_FOUND') return String(err.message ?? '').includes(`/verbs/${dir}/`);
  // esbuild's glob-import table: "Module not found in bundle: ../verbs/<dir>/index.ts"
  return /not found in bundle/i.test(String(err?.message ?? '')) && String(err.message).includes(`/verbs/${dir}/`);
}

/** Loads a verb from its lane's module, src/verbs/<dir>/index.ts (`verbs[name]`). */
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

/** A row whose Verb lives in src/verbs/<dir>. */
function row(name: string, group: Group, dir: string, summary: string, noConfigLoad = false): Command {
  return { name, group, summary, noConfigLoad, load: () => loadVerb(dir, name) };
}

/** A row whose Verb is the kernel's own. */
function own(name: string, group: Group, summary: string, noConfigLoad: boolean, verb: () => Promise<Verb>): Command {
  return { name, group, summary, noConfigLoad, load: verb };
}

/**
 * The verb table, Go's order (cli.go commands) less the verbs dev.29
 * deletes (cut-list: profile, migrate, daemon, supervise, components). `cell` keeps only its read-only `list`
 * (O1 + O-a; #286 release: the migration scripts read it), its lifecycle ops stay in verbs/config for the station.
 * Summaries are Go's, byte for byte, except the ones dev.29 reworded (CDEDUP-5, A-C4-6).
 */
export const commands: readonly Command[] = [
  row('file', GroupData, 'file', 'Create, edit, show or comment on a work item; manage its dependencies'),
  row('queue', GroupData, 'queue', 'List work items / show the ready queue'),
  row('cancel', GroupData, 'queue', 'Cancel (abandon) a queued/paused/blocked work item'),
  row('recall', GroupData, 'queue', 'Search project memories (or browse them, with no query)'),
  row('remember', GroupData, 'queue', 'Store a project memory (the write face of `recall`)'),
  row('memory', GroupData, 'queue', 'Show one stored memory (metadata + body, by id), or redact one'),
  row('fleet', GroupData, 'fleet', "The fleet as AIHub sees it, read only: every reporting host's running jobs, steps, models and slots (pf ops manages this host)"),
  row('feedback', GroupData, 'feedback', "Report a problem or a suggestion to the harness maintainers: preview what is sent, send it (kept in a local outbox until accepted), list your reports' state"),
  row('submit', GroupExec, 'exec', 'Submit a WI for execution on this machine (claim)'),
  row('answer', GroupExec, 'exec', "Speak to a WI's current step agent (interject, or wake a parked WI)"),
  row('pause', GroupExec, 'exec', 'Pause a running WI at the next safe boundary (operator pause: clean_pause on the hub)'),
  row('resume', GroupExec, 'exec', "Continue a paused WI (clean_pause=false) or a parked one — another round, or --replan back to draft (reporter, maintainer, admin, or the holding machine's operator as a writer); abandon with pf cancel"),
  row('wrap', GroupExec, 'exec', "Wrap a running WI, or a WI with no bundle, as done (to abandon a parked WI use pf cancel)"),
  row('override', GroupExec, 'exec', "View or change a work item's per-step overlay: the model chain, the skip switch and the params of one step — a queued work item's params included (they ride its attrs until the claim); a models overlay is accepted on a step that already ran or is running too and takes effect on that step's next dispatch"),
  row('params', GroupExec, 'exec', "View one work item's step params: every declared param's final value and the layer it comes from"),
  row('ops', GroupExec, 'exec', 'Daemon ops: local job status, auto-pull switch, max concurrent jobs; end-session recovery'),
  row('watch', GroupExec, 'watch', "Watch work items: one snapshot of a work item, or one step agent's conversation"),
  row('task', GroupExec, 'exec', "The one-shot task agents over a project's workspace (list, show, cancel)"),
  row('step', GroupExec, 'step', "A workflow step's one entry point: hand off, ask, memories, hub (inside a step only)"),
  row('msg', GroupData, 'admin', 'User-to-user messages: direct and group conversations with permanent, server-owned history'),
  row('whoami', GroupMgmt, 'admin', "The calling key's user: id, display name, type, global role, key scope"),
  row('users', GroupMgmt, 'admin', 'User management (M1, admin only; search also for active-project maintainers)'),
  row('api-keys', GroupMgmt, 'admin', 'API key management (M2, admin only; plaintext shown exactly once)'),
  row('machines', GroupMgmt, 'admin', 'Machine identity/liveness face (M3, list and rekey admin only); primary shows or names your primary host'),
  row('projects', GroupMgmt, 'admin', 'Project and membership management (M3), plus the hard delete'),
  row('backup', GroupMgmt, 'admin', 'Write a database snapshot on the server (M4, admin only; every memory, no git repos)'),
  row('cell', GroupMgmt, 'config', "Cells of this Host (one per AIHub profile): list — read-only; the host page's 设置 › AIHub adds, changes and removes them", true),
  row('doctor', GroupDiag, 'doctor', "Check this daemon's health: config, workspace mapping and layout, connectivity, harness setup", true),
  own('version', GroupDiag, 'Print the build version of this pf binary', true, async () => (await import('./version.ts')).versionVerb),
  row('init', GroupDiag, 'config', "Give a workspace its local layout: scratch/, the layout section of AGENTS.md (else CLAUDE.md), the default memory_policy block in the routed Cell's config file", true),
  row('config', GroupMgmt, 'config', 'Read and write the Host and Cell config files (the one supported writer) and reload the daemon', true),
  row('workflows', GroupMgmt, 'workflows', 'List the installed workflow lanes (read-only JSON), show one, validate, lint or simulate lanes; publish, clone, install, uninstall or delete published workflows (AIHub)', true),
  own('aihub', GroupProcess, 'Run the aihub server on the service host (main.go intercepts `pf aihub` before CLI dispatch; this verb serves `pf help aihub` only)', false, async () => (await import('./aihub.ts')).aihubVerb),
];

/** cli.go lookupCommand. */
export function lookupCommand(name: string, table: readonly Command[] = commands): Command | undefined {
  return table.find((c) => c.name === name);
}

/** Help groups, in print order (cli.go helpGroups). */
const helpGroups: readonly { id: Group; title: string }[] = [
  { id: GroupData, title: "Data-plane verbs (via the daemon to the Cell's aihub):" },
  { id: GroupExec, title: 'Execution-plane verbs (local daemon UDS face):' },
  { id: GroupMgmt, title: 'Management face (M1–M5):' },
  { id: GroupDiag, title: 'Diagnostics:' },
  { id: GroupProcess, title: 'Process:' },
];

/** Go's fmt "%-14s": pad to 14 runes. */
const pad14 = (s: string): string => s + ' '.repeat(Math.max(0, 14 - [...s].length));

/** cli.go printUsage: the grouped verb list, the topics and the global flags. */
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
  b += '  --config PATH   config file (default ~/.config/polyforge/cli.toml)\n';
  b += '  --socket PATH   daemon unix socket (env PF_DAEMON_SOCKET)\n';
  b += '  --user ID       caller identity (env PF_USER_ID)\n';
  b += '  --profile NAME  the Cell a Cell-scoped command targets (env PF_PROFILE; else cwd match; else default)\n';
  b += '  --version      print version and exit\n';
  w.write(b);
}

/** cli.go printCommandUsage: "usage: <Usage>\n\n<Summary>\n"; an unknown verb is "pf: unknown command %q", 2. */
export async function printCommandUsage(w: Writer, name: string, table: readonly Command[] = commands): Promise<number> {
  const cmd = lookupCommand(name, table);
  if (!cmd) {
    w.write(`pf: unknown command ${goQuote(name)}\n`);
    return 2;
  }
  const verb = await cmd.load();
  w.write(`usage: ${verb.usage}\n\n${cmd.summary}\n`);
  return 0;
}

/** The one help topic: `pf help extensions`. */
export const helpTopicExtensions = 'extensions';

/** The hint naming where the extension points' shapes are documented (doctor's config failure details carry it). */
export const extensionsPointer = 'shapes: docs/extending.md (pf help extensions)';

/** cli.go extensionPoints: one line per user extension point, naming its docs/extending.md subsection. */
const extensionPoints: readonly [string, string][] = [
  ['repos/<repo>/AGENTS.md (else CLAUDE.md)', 'Per-repo rules'],
  ['docs/agents/ area notes', 'Area notes'],
  ['.polyforge.yaml steps.<project>.<step|default>.models, steps.<project>.<step>.skip', 'Model candidates'],
  ['cli.toml [step_tiers] step_tiers.default', 'Host default chain'],
  ['cli.toml [memory_policy."<path>".<entry>]', 'Memory policy'],
  ['cli.toml [workspace."<path>"]', 'Workspace mapping'],
  ['cli.toml [daemon]', 'Daemon knobs'],
  ['cli.toml claude_bin', 'Claude binary'],
  ['workflows dir <bundle>/workflow.yaml, steps/<id>.md', 'Custom workflow bundles'],
];

/** cli.go printExtensions. */
export function printExtensions(w: Writer): void {
  let b = 'Extension points — each documented in one docs/extending.md subsection:\n';
  for (const [what, section] of extensionPoints) b += `  ${what + ' '.repeat(Math.max(0, 54 - [...what].length))} docs/extending.md › ${section}\n`;
  b += 'Daily-use guide: docs/user-guide.md\n';
  w.write(b);
}
