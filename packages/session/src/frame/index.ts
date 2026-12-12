// packages/session/src/frame — Go: internal/polyforge/runtime/{spawn,claudespawn}.go framing, delivery and exit,
// internal/polyforge/task/dispatch.go one-shot framing; V: packages/session/src/adapters/{pi,claude}.ts process
// I/O (polyforge#286 dev.29 HX2, F12b; cut-list M2, O3).
//
// The stdin framing, the message delivery and the exit report of a harness process the caller spawned — shared by
// the station's step and task processes and the workstation's sessions. The caller owns the binary path (a test
// injects fakepi with --pi-bin/--claude-bin), argv beyond the transport flags, environment, setsid, journal and
// teardown; the stdout records are decoded by packages/session/src/parse.

export { MaxLineBytes, LineReader } from './lines.ts';
export {
  type ExitInfo,
  StdoutDrainMs,
  StderrDrainMs,
  StderrTailBytes,
  type HarnessProcess,
  type StdioOptions,
  type Stdio,
  goSignalName,
  attachStdio,
} from './process.ts';
export { type PiCommand, PiCommandError, type PiFrames, attachPi } from './pi.ts';
export {
  ClaudeStreamOutputArgs,
  ClaudeStreamInputArgs,
  ClaudeLifecycleCompleted,
  claudeUserMessage,
  type ClaudeFrames,
  attachClaude,
} from './claude.ts';
export { TaskStderrBytes, attachOnce } from './once.ts';

/** Delivery reports how the harness took a message it accepted. */
export interface Delivery {
  /** the harness command id the message rode (its response record repeated it) */
  commandID: string;
  /** The harness's own word for what it did with the message: DispositionStarted, DispositionQueued or DispositionHandled. */
  disposition: string;
}

/** The process was idle; the message opened a new turn. */
export const DispositionStarted = 'started';
/**
 * A turn was running; the message is queued and handed to the model after the current assistant turn finishes its
 * tool calls, before the next model call (a steer). The harness does not guarantee it stays queued — the
 * transcript marker is the proof of delivery, never this word.
 */
export const DispositionQueued = 'queued';
/** An input handler of the harness consumed the message; no turn ran for it. */
export const DispositionHandled = 'handled';
