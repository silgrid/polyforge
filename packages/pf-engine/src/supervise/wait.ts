// wait.ts — Go: internal/polyforge/supervise/wait.go (polyforge#286 dev.29 D3c).
//
// The wait-call counter. A step agent that waits by issuing `sleep N` as a
// tool call of its own, or that blocks in the shell's `wait` builtin on
// background jobs, spends the step's wall clock on a wait with no condition
// that could end it early. Such a call is counted and surfaced only: no rule
// reads it, no verdict changes because of it and nothing is killed for it.
//
// A wait call is a bash tool call (pi's "bash", Claude Code's "Bash") of one of
// two forms, and one call counts at most once:
//
//   - sleep: the command, trimmed, STARTS with `sleep` and its duration
//     operands sum to more than WaitCallFloor. Its seconds are the operand
//     sum, known when the call starts.
//   - wait: otherwise, the command runs the `wait` builtin at command position.
//     Its seconds are the call's measured wall time, known only when the call
//     ends (or the dispatch does); it counts when that time exceeds
//     WaitCallFloor.

/** The longest leading sleep, or measured `wait` call, that is NOT a wait call (ms). */
export const WaitCallFloor = 3_000;

/** The wait-call forms (WaitCall.form). */
export const WaitFormSleep = 'sleep';
export const WaitFormWait = 'wait';

/** One wait call of a dispatch. */
export interface WaitCall {
  /** WaitFormSleep or WaitFormWait. */
  form: string;
  /** Rounded to whole seconds: the leading sleep's operand sum (sleep form) or the call's measured wall time (wait form). */
  seconds: number;
  /** The command excerpt (trimmed, at most 120 characters). */
  argv: string;
  /** The harness's id of the tool call. */
  toolCallId: string;
  /** When the tool call started. */
  at: Date;
  /** The dispatch's totals including this call. */
  waitCalls: number;
  waitSeconds: number;
}

/**
 * Go: detectWaitCall — the wait call a tool start is, if it is one. command is
 * the tool's command line as summarizeTool rendered it. null = not one.
 */
export function detectWaitCall(id: string, name: string, command: string, at: Date): WaitCall | null {
  void id;
  void name;
  void command;
  void at;
  throw new Error('unimplemented: detectWaitCall');
}

/**
 * Go: detectWaitBuiltinCall — the wait-form candidate a tool start is, if its
 * command runs the `wait` builtin; its seconds are left for the Tracker.
 */
export function detectWaitBuiltinCall(id: string, name: string, command: string, at: Date): WaitCall | null {
  void id;
  void name;
  void command;
  void at;
  throw new Error('unimplemented: detectWaitBuiltinCall');
}

/** Go: leadingSleep — the duration (ms) of a command that starts with `sleep <N>`; null = not one. */
export function leadingSleep(cmd: string): number | null {
  void cmd;
  throw new Error('unimplemented: leadingSleep');
}

/** Go: waitBuiltin — whether a command line runs the `wait` builtin at command position. */
export function waitBuiltin(cmd: string): boolean {
  void cmd;
  throw new Error('unimplemented: waitBuiltin');
}
