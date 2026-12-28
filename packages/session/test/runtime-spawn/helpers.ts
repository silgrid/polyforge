import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';

export const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));

export const testSession = '0b9f6a52-3c1d-4e8f-9a7b-1c2d3e4f5a6b';

const cleanups = new WeakMap<TestContext, Array<() => unknown>>();

// Register a process's teardown here, not with t.after: node:test runs its hooks first in, first out and stops at a failing one,
// so a temp dir would go while a process still writes into it.
export function cleanup(t: TestContext, fn: () => unknown): void {
  let fns = cleanups.get(t);
  if (fns === undefined) {
    const stack: Array<() => unknown> = [];
    cleanups.set(t, stack);
    t.after(async () => {
      let failure: { err: unknown } | undefined;
      while (stack.length > 0) {
        try {
          await stack.pop()!();
        } catch (err) {
          failure ??= { err };
        }
      }
      if (failure !== undefined) throw failure.err;
    });
    fns = stack;
  }
  fns.push(fn);
}

export async function tempDir(t: TestContext, prefix = 'D1c-sp-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanup(t, () => rm(dir, { recursive: true, force: true }));
  return dir;
}

export function setEnv(t: TestContext, vars: Record<string, string | undefined>): void {
  const saved: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(vars)) {
    saved[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  cleanup(t, () => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

export async function claudeHome(t: TestContext): Promise<string> {
  const home = await tempDir(t, 'D1c-home-');
  setEnv(t, { HOME: home });
  return join(home, '.claude');
}

export async function standIn(dir: string, body: string, name = 'harness'): Promise<string> {
  const bin = join(dir, name);
  await writeFile(bin, '#!/bin/sh\n' + body);
  await chmod(bin, 0o755);
  return bin;
}

let built: { dir: string; bin: string } | undefined;
const startHome = process.env.HOME;

export function fakepiBin(): string {
  if (built) return built.bin;
  const dir = spawnSync('mktemp', ['-d', join(tmpdir(), 'D1c-fakepi-XXXXXX')], { encoding: 'utf8' }).stdout.trim();
  const bin = join(dir, 'fakepi');
  const r = spawnSync('go', ['build', '-o', bin, './test/fakepi'], {
    cwd: repoRoot, encoding: 'utf8', env: { ...process.env, HOME: startHome, GOWORK: 'off' },
  });
  if (r.status !== 0) throw new Error(`go build test/fakepi: ${r.stderr}`);
  built = { dir, bin };
  process.once('exit', () => spawnSync('rm', ['-rf', dir]));
  return bin;
}

export async function fakepiWrapper(dir: string, plans: string, name = 'pi'): Promise<string> {
  return standIn(dir, `FAKEPI_PLANS='${plans}' FAKEPI_TEST_PID='${process.pid}' exec '${fakepiBin()}' "$@"\n`, name);
}

export function killGroupAfter(t: TestContext, pgid: () => number): void {
  cleanup(t, async () => {
    const g = pgid();
    if (g <= 1) return;
    try {
      process.kill(-g, 'SIGKILL');
    } catch {
      return;
    }
    await until(`process group ${g} gone after SIGKILL`, () => {
      try {
        process.kill(-g, 0);
        return false;
      } catch {
        return true;
      }
    });
  });
}

export async function alive(pid: number): Promise<boolean> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch {
    return false;
  }
}

export async function waitGone(pid: number, boundMs = 10_000): Promise<void> {
  const deadline = Date.now() + boundMs;
  while (await alive(pid)) {
    if (Date.now() > deadline) throw new Error(`pid ${pid} still alive after ${boundMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export async function until(what: string, cond: () => boolean | Promise<boolean>, boundMs = 10_000): Promise<void> {
  const deadline = Date.now() + boundMs;
  while (!await cond()) {
    if (Date.now() > deadline) throw new Error(`${what} (within ${boundMs}ms)`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export async function procEnviron(pid: number): Promise<Record<string, string>> {
  const raw = await readFile(`/proc/${pid}/environ`, 'utf8');
  const out: Record<string, string> = {};
  for (const kv of raw.split('\0')) {
    if (kv === '') continue;
    const i = kv.indexOf('=');
    out[i < 0 ? kv : kv.slice(0, i)] = i < 0 ? '' : kv.slice(i + 1);
  }
  return out;
}

export async function mkdirp(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  return dir;
}
