// python.ts — the step scripts' interpreter, resolved once at the station's start (Go daemon/main.go: cli.ResolvePython
// with exec.LookPath and cli.ProbePython): [daemon] python, else python3 on the station's PATH, at least MinPython.
// A missing or too old one refuses the start, naming it. Go: internal/polyforge/cli/python.go (polyforge#286 dev.29
// E6). pf-cli's doctor carries the same rule for its check row (verbs/doctor/host.ts resolvePython, not exported).

import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';
import { MinPython, minPythonString } from '@polyforge/pf-core/config';

const PythonSourceConfig = '[daemon] python';
const PythonSourcePath = 'python3 on PATH';
const pythonProbeScript = "import sys; print('%d.%d.%d' % tuple(sys.version_info[:3]))";

/** Go ProbePython: the interpreter's version text (-I, 10 s bound). */
function probePython(path: string, env: Readonly<Record<string, string | undefined>>): Promise<string> {
  return new Promise((res, rej) => {
    execFile(path, ['-I', '-c', pythonProbeScript], { timeout: 10_000, encoding: 'utf8', env: { ...env } }, (err, stdout, stderr) => {
      if (err) {
        const msg = stderr.trim() || err.message;
        rej(new Error(`${path} does not answer its version: ${msg}`));
        return;
      }
      res(stdout.trim());
    });
  });
}

/** Go parsePythonVersion: "<major>.<minor>[.<micro>]". */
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

/** Go exec.LookPath over the station's PATH (async; null = not found). */
export async function lookPath(name: string, pathValue: string): Promise<string | null> {
  const ok = async (p: string): Promise<boolean> => {
    try {
      if (!(await stat(p)).isFile()) return false;
      await access(p, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (name.includes('/')) return (await ok(name)) ? name : null;
  for (let dir of pathValue.split(delimiter)) {
    if (dir === '') dir = '.';
    const p = join(dir, name);
    if (await ok(p)) return dir === '.' ? `./${name}` : p;
  }
  return null;
}

/** Go ResolvePython: the interpreter's absolute path; rejects naming why and the remedy. */
export async function resolvePython(configured: string, env: Readonly<Record<string, string | undefined>>, cwd: string): Promise<string> {
  const remedy = `install Python >= ${minPythonString()}, or point [daemon] python at one (\`pf config set python <absolute path>\`)`;
  let path = configured;
  let source = PythonSourceConfig;
  if (configured === '') {
    source = PythonSourcePath;
    const p = await lookPath('python3', env['PATH'] ?? '');
    if (p === null) throw new Error(`python3 is not on PATH (the workflow step scripts run under it): ${remedy}`);
    path = resolve(cwd, p);
  }
  let v: string;
  try {
    v = await probePython(path, env);
  } catch (err) {
    throw new Error(`${source} ${path}: ${(err as Error).message}: ${remedy}`);
  }
  const mm = parsePythonVersion(v);
  if (mm === null) throw new Error(`${source} ${path} answered ${JSON.stringify(v)}, not a Python version: ${remedy}`);
  const [major, minor] = mm;
  if (major < MinPython[0] || (major === MinPython[0] && minor < MinPython[1])) {
    throw new Error(`${source} ${path} is Python ${v}, older than ${minPythonString()} (the workflow step scripts need ${minPythonString()} or newer): ${remedy}`);
  }
  return path;
}
