// Test helpers of the frame layer (polyforge#286 dev.29 HX2): the Go test double test/fakepi (the pi persona, and
// the fake claude when argv[1] is -p) built once per test process with GOWORK=off, a capsule for it, and small
// Node stand-ins for the shapes the Go double never produces. Every process a test starts leads its own process
// group and is killed with it when the test ends; nothing else is ever signalled.
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';

export const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));

let built: { dir: string; bin: string } | undefined;

/** The Go fakepi binary (built once per test process; removed at exit). */
export function fakepiBin(): string {
  if (built) return built.bin;
  const dir = spawnSync('mktemp', ['-d', join(tmpdir(), 'hx2-fakepi-XXXXXX')], { encoding: 'utf8' }).stdout.trim();
  const bin = join(dir, 'fakepi');
  const r = spawnSync('go', ['build', '-o', bin, './test/fakepi'], {
    cwd: repoRoot, encoding: 'utf8', env: { ...process.env, GOWORK: 'off' },
  });
  if (r.status !== 0) throw new Error(`go build test/fakepi: ${r.stderr}`);
  built = { dir, bin };
  process.once('exit', () => spawnSync('rm', ['-rf', dir]));
  return bin;
}

export interface Capsule {
  dir: string;
  wi: string;
  home: string;
  env: NodeJS.ProcessEnv;
}

/** A capsule the fake runs in, with its plan (FAKEPI_PLANS/<wi>.json) and a private HOME. */
export async function capsule(t: TestContext, plan: object = { actions: [] }): Promise<Capsule> {
  const dir = await mkdtemp(join(tmpdir(), 'hx2-capsule-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const wi = 'wi_hx2';
  const plans = join(dir, '.plans');
  const home = join(dir, '.home');
  await mkdir(plans, { recursive: true });
  await mkdir(home, { recursive: true });
  await mkdir(join(dir, 'runtime-state'), { recursive: true });
  await writeFile(join(plans, `${wi}.json`), JSON.stringify(plan));
  const env: NodeJS.ProcessEnv = { ...process.env, PF_WI_ID: wi, FAKEPI_PLANS: plans, FAKEPI_TEST_PID: String(process.pid), HOME: home };
  delete env.CLAUDE_CONFIG_DIR;
  delete env.NODE_ENV;
  return { dir, wi, home, env };
}

/** Starts a process in its own group (killed with the group when the test ends). */
export function start(t: TestContext, bin: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): ChildProcessWithoutNullStreams {
  const child = spawn(bin, args, { cwd, env, stdio: 'pipe', detached: true });
  t.after(() => killGroup(child.pid));
  return child;
}

export function killGroup(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // already gone
  }
}

/** Starts the fake in c: the pi persona (`--mode rpc`) or the claude persona (`-p … --session-id`), and journals it. */
export async function startFake(t: TestContext, c: Capsule, persona: 'pi' | 'claude', spawnN = 1): Promise<ChildProcessWithoutNullStreams> {
  const args = persona === 'pi'
    ? ['--mode', 'rpc']
    : ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--input-format', 'stream-json',
      '--session-id', '0b6e3f5c-6c1f-4f7e-9a2e-3d1c2b4a5e6f'];
  const child = start(t, fakepiBin(), args, c.dir, c.env);
  // the spawn journal entry the station writes right after the birth (the fake reads its identity from it)
  await appendFile(join(c.dir, 'runtime-state', 'spawn-journal.jsonl'), JSON.stringify({
    pid: child.pid, step_id: 'build', work_item: c.wi, session_handle: 'ab12cd34', spawn_n: spawnN,
  }) + '\n');
  return child;
}

/** The fake's own journal lines (logs/fakepi.jsonl or logs/fakeclaude.jsonl). */
export async function journal(c: Capsule, persona: 'pi' | 'claude'): Promise<Record<string, unknown>[]> {
  const text = await readFile(join(c.dir, 'logs', persona === 'pi' ? 'fakepi.jsonl' : 'fakeclaude.jsonl'), 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
}

/** A Node stand-in: script runs with `node -e` (its own group), stdin/stdout piped. */
export function node(t: TestContext, script: string, env: NodeJS.ProcessEnv = {}): ChildProcessWithoutNullStreams {
  const e = { ...process.env, ...env };
  delete e.NODE_ENV;
  return start(t, process.execPath, ['-e', script], tmpdir(), e);
}

/** Polls cond every 10 ms until it holds (or throws after boundMs). */
export async function until(what: string, cond: () => boolean, boundMs = 5000): Promise<void> {
  const deadline = Date.now() + boundMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`${what} (within ${boundMs}ms)`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

/** Polls an async probe every 20 ms until it answers a non-empty list (or throws after boundMs). */
export async function eventually<T>(what: string, probe: () => Promise<T[]>, boundMs = 5000): Promise<T[]> {
  const deadline = Date.now() + boundMs;
  for (;;) {
    const got = await probe();
    if (got.length > 0) return got;
    if (Date.now() > deadline) throw new Error(`${what} (within ${boundMs}ms)`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

/** A log sink for StdioOptions.log. */
export function logLines(): { log: (text: string) => void; lines: string[] } {
  const lines: string[] = [];
  return { log: text => void lines.push(text), lines };
}
