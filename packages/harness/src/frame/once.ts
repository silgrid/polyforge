// once.ts — Go: internal/polyforge/task/dispatch.go ExecRunner.command (the prompt as the whole stdin) and Run's
// stdout loop and exit, boundedBuf (polyforge#286 dev.29 HX2, F12b). The token budget, the stuck judge, the report
// and the task's argv/environment stay with the task lane (E8).
//
// A one-shot harness run (a task: `claude -p … --output-format stream-json`, `pi -p --mode json`): the prompt is
// the whole stdin, then EOF; the stdout records go to onLine; the stderr keeps its first TaskStderrBytes for the
// failure's wording.

import { attachStdio, type HarnessProcess, type Stdio, type StdioOptions } from './process.ts';

/** Go boundedBuf{max: 8 << 10}: the stderr bytes a one-shot run keeps (its first ones). */
export const TaskStderrBytes = 8 << 10;

/**
 * Writes prompt as proc's whole stdin and ends it (a pipe the process closed early is not an error: the exit
 * tells), and reads the run; o.stderrKeep defaults to 'head' and o.stderrBytes to TaskStderrBytes.
 */
export function attachOnce(proc: HarnessProcess, prompt: string, onLine: (line: string) => void, o: StdioOptions = {}): Stdio {
  const stdio = attachStdio(proc, onLine, { stderrKeep: 'head', stderrBytes: TaskStderrBytes, ...o });
  // Go exec copies a Reader stdin and ignores the pipe's EPIPE: a harness that stops reading early is told by its
  // exit, never by the write (attachStdio holds the stdin error)
  if (proc.stdin !== null && !stdio.inputClosed()) proc.stdin.write(prompt, () => {});
  stdio.closeInput();
  return stdio;
}
