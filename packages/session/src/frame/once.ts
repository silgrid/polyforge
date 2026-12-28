import { attachStdio, type HarnessProcess, type Stdio, type StdioOptions } from './process.ts';

export const TaskStderrBytes = 8 << 10;

export function attachOnce(proc: HarnessProcess, prompt: string, onLine: (line: string) => void, o: StdioOptions = {}): Stdio {
  const stdio = attachStdio(proc, onLine, { stderrKeep: 'head', stderrBytes: TaskStderrBytes, ...o });
  if (proc.stdin !== null && !stdio.inputClosed()) proc.stdin.write(prompt, () => {});
  stdio.closeInput();
  return stdio;
}
