// Test helpers of the step spawners (polyforge#286 dev.29 D1c): temp dirs, process.env overrides restored after
// each case, /bin/sh and node stand-ins for the harness binary (Go's standIn and TestHelperProcess), the Go test
// double test/fakepi built once per test process with GOWORK=off, and process probes. Every process a test starts
// leads its own group (the spawners start them detached) and is killed with it when the test ends; nothing else is
// ever signalled.
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import { TokenRegistry } from '../../src/token/index.ts';

export const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));

/** A canonical session uuid (Go claudespawn_test testSession). */
export const testSession = '0b9f6a52-3c1d-4e8f-9a7b-1c2d3e4f5a6b';

/** A temp dir removed when the test ends. */
export async function tempDir(t: TestContext, prefix = 'D1c-sp-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** Sets (string) or unsets (undefined) process.env names for the rest of the test; restored when it ends. */
export function setEnv(t: TestContext, vars: Record<string, string | undefined>): void {
  const saved: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(vars)) {
    saved[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

/** Points HOME at a fresh dir (the station's $HOME/.claude moves with it) and answers that .claude. */
export async function claudeHome(t: TestContext): Promise<string> {
  const home = await tempDir(t, 'D1c-home-');
  setEnv(t, { HOME: home });
  return join(home, '.claude');
}

/** A fresh token registry and the spawner options over it. */
export function tokenOpts(cell = 'default'): { tokens: TokenRegistry; cell: string } {
  return { tokens: new TokenRegistry(), cell };
}

/** Go standIn: an executable /bin/sh script in dir. */
export async function standIn(dir: string, body: string, name = 'harness'): Promise<string> {
  const bin = join(dir, name);
  await writeFile(bin, '#!/bin/sh\n' + body);
  await chmod(bin, 0o755);
  return bin;
}

/** A node stand-in: script (an ES module body) run by this node through a /bin/sh wrapper named name in dir. */
export async function nodeStandIn(dir: string, script: string, name = 'harness'): Promise<string> {
  const file = join(dir, name + '.mjs');
  await writeFile(file, script);
  return standIn(dir, `exec '${process.execPath}' '${file}' "$@"\n`, name);
}

let built: { dir: string; bin: string } | undefined;
/** The HOME this test process started with: the Go build cache lives under it, whatever a test points HOME at. */
const startHome = process.env.HOME;

/** The Go fakepi binary (test/fakepi; built once per test process, removed at exit). */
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

/**
 * A --pi-bin / --claude-bin for fakepi: a wrapper that hands the fake its plan dir and the test's pid (the station's
 * allow-list keeps FAKEPI_* out of a step's environment, as it keeps every test variable out) and execs it.
 */
export async function fakepiWrapper(dir: string, plans: string, name = 'pi'): Promise<string> {
  return standIn(dir, `FAKEPI_PLANS='${plans}' FAKEPI_TEST_PID='${process.pid}' exec '${fakepiBin()}' "$@"\n`, name);
}

/** Kills the process group pgid (SIGKILL) when the test ends. */
export function killGroupAfter(t: TestContext, pgid: () => number): void {
  t.after(() => {
    const g = pgid();
    if (g > 1) {
      try {
        process.kill(-g, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  });
}

/** Whether pid exists (a zombie counts as gone). */
export async function alive(pid: number): Promise<boolean> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch {
    return false;
  }
}

/** Polls until pid is gone (or throws after boundMs). */
export async function waitGone(pid: number, boundMs = 10_000): Promise<void> {
  const deadline = Date.now() + boundMs;
  while (await alive(pid)) {
    if (Date.now() > deadline) throw new Error(`pid ${pid} still alive after ${boundMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Polls cond every 20 ms until it holds (or throws after boundMs). */
export async function until(what: string, cond: () => boolean | Promise<boolean>, boundMs = 10_000): Promise<void> {
  const deadline = Date.now() + boundMs;
  while (!await cond()) {
    if (Date.now() > deadline) throw new Error(`${what} (within ${boundMs}ms)`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Polls until path exists and answers its content. */
export async function waitFile(path: string, boundMs = 10_000): Promise<string> {
  let text: string | null = null;
  await until(`${path} never appeared`, async () => {
    text = await readFile(path, 'utf8').catch(() => null);
    return text !== null;
  }, boundMs);
  return text!;
}

/** /proc/<pid>/environ as name → value. */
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

/** Creates dir (recursive). */
export async function mkdirp(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  return dir;
}
