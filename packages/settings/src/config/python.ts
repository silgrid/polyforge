import { diagnosticString } from '@polyforge/kernel';
// python.ts — the step scripts' interpreter (Go: internal/polyforge/cli/python.go ResolvePython, ProbePython):
// [daemon] python, else python3 on PATH, at least MinPython. The station refuses to start without one and the
// doctor's python3 row applies the same rule (polyforge#286 dev.30 M3: one copy for both).

import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { startErrorText } from '@polyforge/kernel';
import { MinPython, minPythonString } from './daemon.ts';

export const PythonSourceConfig = '[daemon] python';
export const PythonSourcePath = 'python3 on PATH';

/** A resolved interpreter (Go PythonInterp). */
export interface PythonInterp {
  path: string;
  version: string;
  source: string;
}

/** A version question (Go ProbePython): resolves the version text; rejects naming why. */
export type PythonProbe = (path: string) => Promise<string>;

const pythonProbeScript = "import sys; print('%d.%d.%d' % tuple(sys.version_info[:3]))";

/** Go ProbePython under env: asks the interpreter at path for its version (-I, killed after 10 s). */
export function probePython(env: Readonly<Record<string, string | undefined>>): PythonProbe {
  return (path) => new Promise((res, rej) => {
    execFile(path, ['-I', '-c', pythonProbeScript], { timeout: 10_000, killSignal: 'SIGKILL', encoding: 'utf8', env: { ...env } }, (err, stdout, stderr) => {
      if (!err) return res(stdout.trim());
      const e = err as NodeJS.ErrnoException & { code?: unknown; signal?: NodeJS.Signals | null };
      const why = typeof e.code === 'number' ? `exit status ${e.code}`
        : e.signal ? `signal: ${e.signal === 'SIGKILL' ? 'killed' : e.signal}` : startErrorText(path, e);
      rej(new Error(`${path} does not answer its version: ${stderr.trim() || why}`));
    });
  });
}

/** Go parsePythonVersion: "<major>.<minor>[.<micro>]", each a strconv.Atoi number that is not negative. */
function parsePythonVersion(v: string): [number, number] | null {
  const parts = v.split('.');
  if (parts.length < 2 || parts.length > 3) return null;
  const nums: number[] = [];
  for (const p of parts) {
    if (!/^[+-]?[0-9]+$/.test(p)) return null;
    const n = Number(p);
    if (!Number.isSafeInteger(n) || n < 0) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!];
}

/**
 * Go ResolvePython: configured ([daemon] python, "" = unset), else python3 found by lookPath, its version at least
 * MinPython; rejects naming why and the remedy.
 */
export async function resolvePython(configured: string, lookPath: (name: string) => string | null | Promise<string | null>, probe: PythonProbe): Promise<PythonInterp> {
  const inp: PythonInterp = { path: configured, version: '', source: PythonSourceConfig };
  const remedy = `install Python >= ${minPythonString()}, or point [daemon] python at one (\`pf config set python <absolute path>\`)`;
  if (configured === '') {
    inp.source = PythonSourcePath;
    const p = await lookPath('python3');
    if (p === null) throw new Error(`python3 is not on PATH (the workflow step scripts run under it): ${remedy}`);
    inp.path = resolve(p);
  }
  try {
    inp.version = await probe(inp.path);
  } catch (err) {
    throw new Error(`${inp.source} ${inp.path}: ${(err as Error).message}: ${remedy}`);
  }
  const mm = parsePythonVersion(inp.version);
  if (mm === null) throw new Error(`${inp.source} ${inp.path} answered ${diagnosticString(inp.version)}, not a Python version: ${remedy}`);
  const [major, minor] = mm;
  if (major < MinPython[0] || (major === MinPython[0] && minor < MinPython[1])) {
    throw new Error(`${inp.source} ${inp.path} is Python ${inp.version}, older than ${minPythonString()} (the workflow step scripts need ${minPythonString()} or newer): ${remedy}`);
  }
  return inp;
}
