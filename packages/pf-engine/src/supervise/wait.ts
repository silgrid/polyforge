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
//     operands sum to more than WaitCallFloor. Only that leading form counts:
//     a short `sleep` inside a condition loop is the legal way to wait and is
//     never counted, and neither is a sleep that is not the command's first
//     word. Its seconds are the operand sum, known when the call starts.
//   - wait: otherwise, the command runs the `wait` builtin at command position
//     (waitBuiltin). Its seconds are the call's measured wall time, known only
//     when the call ends (or the dispatch does, for a call still blocked
//     then); it counts when that time exceeds WaitCallFloor.
//
// Both translators hand every tool start to the Tracker with the tool's name
// and arguments, so the Tracker detects it for every harness at one place.
//
// Go strings are bytes; the commands here are JS strings in pf-core's
// surrogate-escape form (an invalid byte is one lone surrogate), so a code
// point is one Go rune and every separator tested is ASCII.

import { gotext } from '@polyforge/pf-core/config';

/** The longest leading sleep, or measured `wait` call, that is NOT a wait call (ms). */
export const WaitCallFloor = 3_000;

/** The wait-call forms (WaitCall.form). */
export const WaitFormSleep = 'sleep';
export const WaitFormWait = 'wait';

/** Bounds the command excerpt a wait call keeps, in characters. */
export const maxWaitArgv = 120;

/** Caps one call's counted seconds (a `sleep 1e99`-sized operand must not overflow the sums). */
export const maxWaitSeconds = 2147483647; // math.MaxInt32

/** Bounds the wait calls a tracker holds for a reader that never takes them; the counters keep counting past it. */
export const maxPendingWaitCalls = 256;

const NS_PER_S = 1_000_000_000n;
const waitCallFloorNs = BigInt(WaitCallFloor) * 1_000_000n;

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

/** Go: time.Duration(ns).Seconds() — whole seconds plus the fraction, as Go computes it. */
export function durationSeconds(ns: bigint): number {
  return Number(ns / NS_PER_S) + Number(ns % NS_PER_S) / 1e9;
}

/** Go's math.Round for the non-negative values here (half away from zero). */
function roundHalfAway(x: number): number {
  return x < 0 ? -Math.round(-x) : Math.round(x);
}

/** Go: isBashTool — strings.EqualFold(name, "bash") ('s' folds with 'ſ' too). */
export function isBashTool(name: string): boolean {
  return /^[bB][aA][sSſ][hH]$/u.test(name);
}

/** strings.Fields: the words between runs of Go white space. */
function goFields(s: string): string[] {
  const out: string[] = [];
  let word = '';
  for (const ch of s) {
    if (gotext.isGoSpace(ch.codePointAt(0)!)) {
      if (word !== '') out.push(word);
      word = '';
    } else {
      word += ch;
    }
  }
  if (word !== '') out.push(word);
  return out;
}

/**
 * Go: leadingSleep — the duration (ns, Go's time.Duration) of a command that
 * starts with `sleep <N>`: N is a non-negative decimal number with an optional
 * unit suffix (s, m, h, d), and several operands sum (`sleep 1m 30s`), as
 * sleep(1) does. The operands end at the first shell separator (`;`, `&`, `|`,
 * a newline, a redirection, a parenthesis or a comment); a redirection's
 * file-descriptor word (the `2` of `2>/dev/null`) is part of the redirection,
 * never an operand. An operand sleep would refuse, or one only the shell can
 * evaluate (`sleep $N`), answers null.
 */
export function leadingSleep(cmd: string): bigint | null {
  cmd = gotext.trimSpace(cmd);
  if (!cmd.startsWith('sleep')) return null;
  let rest = cmd.slice('sleep'.length);
  if (rest === '' || (rest[0] !== ' ' && rest[0] !== '\t')) return null;
  let i = -1;
  for (let k = 0; k < rest.length; k++) {
    if (';&|\n<>()#`'.includes(rest[k]!)) {
      i = k;
      break;
    }
  }
  if (i >= 0) {
    if (rest[i] === '<' || rest[i] === '>') {
      let j = i;
      while (j > 0 && rest[j - 1]! >= '0' && rest[j - 1]! <= '9') j--;
      if (j < i && (rest[j - 1] === ' ' || rest[j - 1] === '\t')) {
        i = j; // a whole word of digits: the redirected descriptor
      }
    }
    rest = rest.slice(0, i);
  }
  const ops = goFields(rest);
  if (ops.length === 0) return null;
  let secs = 0;
  for (const op of ops) {
    const s = sleepOperand(op);
    if (s === null) return null;
    secs += s;
  }
  secs = Math.min(secs, maxWaitSeconds);
  // time.Duration(secs * float64(time.Second)): float64 -> int64 truncates
  return BigInt(Math.trunc(secs * 1e9));
}

/** Go: sleepOperand — one sleep(1) operand in seconds; null = not a literal duration. */
function sleepOperand(op: string): number | null {
  let unit = 1;
  switch (op[op.length - 1]) {
    case 's':
      op = op.slice(0, -1);
      break;
    case 'm':
      unit = 60;
      op = op.slice(0, -1);
      break;
    case 'h':
      unit = 3600;
      op = op.slice(0, -1);
      break;
    case 'd':
      unit = 86400;
      op = op.slice(0, -1);
      break;
  }
  let digits = 0;
  for (const r of op) {
    if (r >= '0' && r <= '9') digits++;
    else if (r !== '.') return null; // a sign, an exponent, a variable: not a literal duration
  }
  if (digits === 0) return null;
  // strconv.ParseFloat on digits and dots: more than one dot is a syntax
  // error, an overflow (±Inf) a range error — both refuse
  if (op.indexOf('.') !== op.lastIndexOf('.')) return null;
  const f = Number(op);
  if (!Number.isFinite(f)) return null;
  return f * unit;
}

/**
 * Go: detectWaitCall — the wait call a tool start is, if it is one. command is
 * the tool's command line as summarizeTool rendered it. null = not one.
 */
export function detectWaitCall(id: string, name: string, command: string, at: Date): WaitCall | null {
  if (!isBashTool(name)) return null;
  const d = leadingSleep(command);
  if (d === null || d <= waitCallFloorNs) return null;
  return {
    form: WaitFormSleep,
    seconds: roundHalfAway(durationSeconds(d)),
    argv: excerpt(gotext.trimSpace(command), maxWaitArgv),
    toolCallId: id,
    at,
    waitCalls: 0,
    waitSeconds: 0,
  };
}

/**
 * Go: detectWaitBuiltinCall — the wait-form candidate a tool start is, if its
 * command runs the `wait` builtin; its seconds are left for the Tracker.
 */
export function detectWaitBuiltinCall(id: string, name: string, command: string, at: Date): WaitCall | null {
  if (!isBashTool(name) || !waitBuiltin(command)) return null;
  return {
    form: WaitFormWait,
    seconds: 0,
    argv: excerpt(gotext.trimSpace(command), maxWaitArgv),
    toolCallId: id,
    at,
    waitCalls: 0,
    waitSeconds: 0,
  };
}

/**
 * Go: waitBuiltin — whether a command line runs the `wait` builtin: a word
 * that is exactly `wait`, unquoted, at command position — the start of the
 * line, or after `;`, `&`, `&&`, `|`, `||`, a newline, a parenthesis or a
 * brace, or after the reserved words `do`, `then`, `else` and `!`. The `&` of a
 * redirection (`2>&1`, `&>file`) is no separator.
 */
export function waitBuiltin(cmd: string): boolean {
  let cmdPos = true; // the next word starts a command
  const n = cmd.length;
  for (let i = 0; i < n; ) {
    const c = cmd[i]!;
    if (c === ' ' || c === '\t') {
      i++;
      continue;
    }
    if (c === '\n' || c === ';' || c === '|' || c === '(' || c === ')' || c === '{' || c === '}') {
      cmdPos = true;
      i++;
      continue;
    }
    if (c === '&') {
      if ((i > 0 && (cmd[i - 1] === '>' || cmd[i - 1] === '<')) || (i + 1 < n && cmd[i + 1] === '>')) {
        cmdPos = false; // a redirection's &, not a job separator
      } else {
        cmdPos = true;
      }
      i++;
      continue;
    }
    if (c === '#') {
      while (i < n && cmd[i] !== '\n') i++;
      continue;
    }
    // one word: up to the next unquoted blank or separator
    const start = i;
    let quoted = false;
    while (i < n) {
      const w = cmd[i]!;
      if (w === ' ' || w === '\t' || w === '\n' || w === ';' || w === '&' || w === '|' || w === '(' || w === ')') break;
      if (w === '\\') {
        quoted = true;
        i += 2;
        continue;
      }
      if (w === "'" || w === '"') {
        quoted = true;
        const j = cmd.indexOf(w, i + 1);
        i = j >= 0 ? j + 1 : n;
        continue;
      }
      i++;
    }
    const word = cmd.slice(start, Math.min(i, n));
    if (cmdPos && !quoted && word === 'wait') return true;
    switch (word) {
      case 'do':
      case 'then':
      case 'else':
      case '!':
        cmdPos = !quoted && cmdPos;
        break;
      default:
        cmdPos = false;
    }
  }
  return false;
}

/** Go: excerpt — s cut to at most n characters (runes). */
export function excerpt(s: string, n: number): string {
  let i = 0;
  let pos = 0;
  for (const ch of s) {
    if (i === n) return s.slice(0, pos);
    i++;
    pos += ch.length;
  }
  return s;
}
