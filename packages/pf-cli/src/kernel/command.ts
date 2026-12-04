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
import type { FlagSet, Writer } from './flag.ts';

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

/** Thrown by Command.load when the verb's module is not in this build (a lane not landed yet). */
export class VerbMissingError extends Error {
  constructor(name: string, options?: ErrorOptions) {
    super(`${name}: not in this build of the TS pf yet`, options);
    this.name = 'VerbMissingError';
  }
}

/** The verb table, Go's order (cli.go commands) less the verbs dev.29 deletes (cut-list: profile, migrate, daemon, supervise, components). */
export const commands: readonly Command[] = [];

/** cli.go lookupCommand. */
export function lookupCommand(name: string, table: readonly Command[] = commands): Command | undefined {
  throw new Error('unimplemented: lookupCommand');
}

/** cli.go printUsage: the grouped verb list, the topics and the global flags. */
export function printUsage(w: Writer, table: readonly Command[] = commands): void {
  throw new Error('unimplemented: printUsage');
}

/** cli.go printCommandUsage: "usage: <Usage>\n\n<Summary>\n"; an unknown verb is "pf: unknown command %q", 2. */
export async function printCommandUsage(w: Writer, name: string, table: readonly Command[] = commands): Promise<number> {
  throw new Error('unimplemented: printCommandUsage');
}

/** The one help topic: `pf help extensions`. */
export const helpTopicExtensions = 'extensions';

/** The hint naming where the extension points' shapes are documented (doctor's config failure details carry it). */
export const extensionsPointer = 'shapes: docs/extending.md (pf help extensions)';

/** cli.go printExtensions. */
export function printExtensions(w: Writer): void {
  throw new Error('unimplemented: printExtensions');
}
