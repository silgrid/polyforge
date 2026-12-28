// The framing and the exit report of a harness process the caller spawned: a step, a task or a workstation session.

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
