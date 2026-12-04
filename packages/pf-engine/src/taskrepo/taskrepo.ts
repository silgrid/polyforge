// Go: internal/polyforge/taskrepo/taskrepo.go (polyforge#286 dev.29 D3b).
//
// taskrepo is polyforge's one way to start git (command) and reads a
// capsule's task repos with it: the task repos under a repos/ directory
// (names) and one hardened read in one of them (git). A task repo is
// agent-controlled, so no git polyforge runs starts a program the
// repository's own config names: fsmonitor, hooks, ssh command and external
// diff are pinned on the command line, which outranks every config file.
// git() adds the read's own rules: system config ignored, inherited GIT_*
// stripped, a hard timeout.
//
// Environments are Go-style `KEY=VALUE` lists (a later duplicate wins, as
// os/exec reads them); the child process is started asynchronously
// (node:child_process execFile), never synchronously.

/** The outcome of one finished command: its whole stdout and stderr (UTF-8) and its failure. */
export interface CmdResult {
  stdout: string;
  stderr: string;
  /** null = exit status 0; an ExitError for a non-zero exit or a kill; any other Error for a start failure */
  err: Error | null;
}

/** Go's *exec.ExitError: the command ran and did not exit 0. */
export class ExitError extends Error {
  /** the exit status; -1 when the process was killed by a signal */
  readonly exitCode: number;
  /** the signal that killed it, or null */
  readonly signalCode: NodeJS.Signals | null;
  /** the command's stderr (Go fills ExitError.Stderr only for Output) */
  readonly stderr: string;
  constructor(exitCode: number, signalCode: NodeJS.Signals | null, stderr: string) {
    super(signalCode ? `signal: ${signalCode === 'SIGKILL' ? 'killed' : signalCode}` : `exit status ${exitCode}`);
    this.name = 'ExitError';
    this.exitCode = exitCode;
    this.signalCode = signalCode;
    this.stderr = stderr;
  }
}

/**
 * One hardened git command, not started (Go's *exec.Cmd as taskrepo.Command
 * answers it). The caller may set stdin, setpgid and waitDelayMs before
 * running it, as Go callers set Stdin, SysProcAttr.Setpgid + Cancel and
 * WaitDelay.
 */
export class Cmd {
  /** the git executable (lookPath) */
  readonly path: string;
  /** the arguments after argv[0]: the hardening flags, then the caller's */
  readonly args: readonly string[];
  /** the working directory ("" = the current one) */
  dir: string;
  /** the environment, Go-style `KEY=VALUE` */
  env: string[];
  /** ends the command: the process (or its group, with setpgid) is killed */
  readonly signal: AbortSignal | null;
  /** written to the command's stdin, then closed (null = no stdin) */
  stdin: string | Uint8Array | null = null;
  /** start the command in its own process group and kill the whole group when signal ends */
  setpgid = false;
  /** after the kill, how long to wait for the output pipes before giving up on them (0 = forever) */
  waitDelayMs = 0;

  constructor(path: string, args: readonly string[], dir: string, env: string[], signal: AbortSignal | null) {
    this.path = path;
    this.args = args;
    this.dir = dir;
    this.env = env;
    this.signal = signal;
  }

  /** Runs the command to its end (Go's Run with buffered Stdout/Stderr); never rejects. */
  run(): Promise<CmdResult> {
    throw new Error('unimplemented: Cmd.run');
  }

  /** Go's Output: resolves stdout; rejects with the ExitError (stderr filled) or the start error. */
  output(): Promise<string> {
    throw new Error('unimplemented: Cmd.output');
  }
}

/**
 * Answers one hardened git command in dir under signal (not started). env is
 * the command's environment (null = env(null)); git is the first executable
 * regular file named git in an absolute directory of env's PATH (its last
 * PATH= entry), else the git on the process's PATH.
 */
export function command(signal: AbortSignal | null, env: string[] | null, dir: string, ...args: string[]): Cmd {
  void signal, env, dir, args;
  throw new Error('unimplemented: command');
}

/** Answers base (null = the process environment) minus every GIT_* and LC_ALL, plus GIT_CONFIG_NOSYSTEM=1, GIT_TERMINAL_PROMPT=0 and LC_ALL=C. */
export function env(base: readonly string[] | null): string[] {
  void base;
  throw new Error('unimplemented: env');
}

/** Runs one hardened git read in dir and answers its stdout (rejecting with an error naming git's stderr when it fails). */
export async function git(dir: string, ...args: string[]): Promise<string> {
  void dir, args;
  throw new Error('unimplemented: git');
}

/** Answers the task repos under reposDir (sorted): every directory not starting with a dot; [] when it cannot be read. */
export async function names(reposDir: string): Promise<string[]> {
  void reposDir;
  throw new Error('unimplemented: names');
}
