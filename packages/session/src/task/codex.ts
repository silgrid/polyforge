import type { HarnessProcess, Stdio } from '../frame/index.ts';

export type CodexOnce = { prompt: string; model: string; effort: string; cwd: string };

export function attachCodexOnce(child: HarnessProcess, once: CodexOnce, onLine: (line: string) => void): Stdio {
  void child;
  void once;
  void onLine;
  throw new Error('Codex tasks are not built yet.');
}
