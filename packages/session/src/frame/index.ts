// packages/session/src/frame — Go: internal/polyforge/runtime/{spawn,claudespawn}.go framing and exit,
// internal/polyforge/task/dispatch.go one-shot framing; V: packages/session/src/adapters/{pi,claude}.ts process
// I/O (polyforge#286 dev.29 HX2, F12b; cut-list M2, O3).
//
// The stdin framing and the exit report of a harness process the caller spawned — shared by the station's
// step and task processes and the workstation's sessions. The caller owns the binary path (a test injects
// fakepi with --pi-bin/--claude-bin), argv beyond the transport flags, environment, setsid, journal and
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
export { type ClaudeFrames, attachClaude } from './claude.ts';
export { TaskStderrBytes, attachOnce } from './once.ts';
