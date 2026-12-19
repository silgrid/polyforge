// packages/session/src/frame — the stdin framing and the exit report of a harness process the caller spawned,
// what packages/session/src/adapters/{pi,claude}.ts process I/O runs on.
//
// Shared by the station's step and task processes and the workstation's sessions. The caller owns the binary path (a test injects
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
  attachStdio,
} from './process.ts';
export { type PiCommand, PiCommandError, type PiFrames, attachPi } from './pi.ts';
export { type ClaudeFrames, attachClaude } from './claude.ts';
export {
  type AcpId,
  type AcpError,
  type AcpRequest,
  type AcpNotification,
  type AcpResponse,
  type AcpMessage,
  type AcpCall,
  type AcpRequestOptions,
  type AcpFrames,
  decodeAcp,
  attachAcp,
} from './acp.ts';
export { TaskStderrBytes, attachOnce } from './once.ts';
