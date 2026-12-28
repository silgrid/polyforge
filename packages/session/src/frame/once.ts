// A one-shot run (a task: `claude -p …`, `pi -p --mode json`): the prompt is the whole stdin, then EOF.

import { attachStdio, type HarnessProcess, type Stdio, type StdioOptions } from './process.ts';

/** The first bytes of stderr a one-shot run keeps, for the failure's wording. */
export const TaskStderrBytes = 8 << 10;

export function attachOnce(proc: HarnessProcess, prompt: string, onLine: (line: string) => void, o: StdioOptions = {}): Stdio {
  const stdio = attachStdio(proc, onLine, { stderrKeep: 'head', stderrBytes: TaskStderrBytes, ...o });
  // A harness that stops reading early is told by its exit, never by the write: attachStdio holds the stdin error.
  if (proc.stdin !== null && !stdio.inputClosed()) proc.stdin.write(prompt, () => {});
  stdio.closeInput();
  return stdio;
}
