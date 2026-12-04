// golock (polyforge#286 dev.29 E6; plan-test §3 G7, T1 G4): one data dir, one engine — across implementations. A
// dev.28 Go `pf daemon` flock's <data-dir>/daemon.lock (cellcfg/hostlock.go); the TS station takes the same lock, so
// a live Go daemon refuses the station, a live station refuses the Go daemon, and a kill -9'd station leaves the lock
// to the next engine. Needs a Go pf: E6_GO_PF=<path> (conformance/go/e6xval/golock.sh builds the tree's, whose lock
// code is dev.28's) — skipped without it. Run it in a network namespace.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { request } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const T = { timeout: 120_000, skip: process.env.E6_GO_PF ? false : 'E6_GO_PF unset (conformance/go/e6xval/golock.sh)' };
const MAIN = fileURLToPath(new URL('../../src/main.ts', import.meta.url));
const WORKFLOWS = fileURLToPath(new URL('../../../../workflows', import.meta.url));

interface Engine {
  child: ChildProcess;
  exit: Promise<number | null>;
  stderr(): string;
}

async function world(): Promise<{ dir: string; dataDir: string; config: string; env: Record<string, string> }> {
  const dir = await mkdtemp(join(tmpdir(), 'pf-e6-golock-'));
  const home = join(dir, 'home');
  const ws = join(dir, 'ws');
  await mkdir(home, { recursive: true });
  await mkdir(ws, { recursive: true });
  const config = join(dir, 'cli.toml');
  await writeFile(config, `[workspace."${ws}"]\nprojects = ["p"]\n`, { mode: 0o600 });
  return { dir, dataDir: join(dir, 'data'), config, env: { HOME: home, PATH: process.env.PATH ?? '/usr/bin:/bin' } };
}

/** One engine on the shared data dir: the Go daemon or the TS station, each on its own socket. */
function engine(kind: 'go' | 'ts', w: Awaited<ReturnType<typeof world>>, sock: string): Engine {
  const flags = ['--socket', sock, '--data-dir', w.dataDir, '--config', w.config, '--server', 'http://127.0.0.1:9', '--api-key', 'k-golock',
    '--machine-id', 'm-golock', '--workflows-dir', WORKFLOWS, '--pi-bin', '/nonexistent/pi', '--claude-bin', '/nonexistent/claude', '--heartbeat-every', '0'];
  const argv = kind === 'go' ? [process.env.E6_GO_PF!, 'daemon', ...flags] : [process.execPath, '--conditions=source', MAIN, ...flags];
  const child = spawn(argv[0]!, argv.slice(1), { env: w.env, cwd: w.dir, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  child.stderr!.on('data', (b: Buffer) => (err += b.toString()));
  return { child, exit: new Promise((r) => child.on('exit', (code) => r(code))), stderr: () => err };
}

function status(sock: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: sock, path: '/status', headers: { Connection: 'close' } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.end();
  });
}

async function serving(e: Engine, sock: string): Promise<void> {
  let exited = false;
  void e.exit.then(() => (exited = true));
  for (const until = Date.now() + 30_000; ; ) {
    try {
      if ((await status(sock)) === 200) return;
    } catch {
      // not yet
    }
    if (exited) throw new Error(`the engine exited during startup: ${e.stderr()}`);
    if (Date.now() > until) throw new Error(`the engine never answered: ${e.stderr()}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function stop(e: Engine): Promise<number | null> {
  if (e.child.exitCode === null && e.child.signalCode === null) e.child.kill('SIGTERM');
  return e.exit;
}

test('a live Go daemon holds the data dir: the TS station refuses it', T, async () => {
  const w = await world();
  const go = engine('go', w, join(w.dir, 'go.sock'));
  try {
    await serving(go, join(w.dir, 'go.sock'));
    const ts = engine('ts', w, join(w.dir, 'ts.sock'));
    const code = await Promise.race([ts.exit, new Promise<'served'>((r) => setTimeout(() => r('served'), 15_000))]);
    if (code === 'served') await stop(ts);
    assert.equal(code, 1, `the station must refuse a data dir a live Go daemon holds: ${ts.stderr()}`);
    const pid = (await readFile(join(w.dataDir, 'daemon.lock'), 'latin1')).trim();
    assert.match(ts.stderr(), new RegExp(`another daemon \\(pid ${pid}\\).*holds the data-dir lock .*daemon\\.lock`));
    assert.equal(await status(join(w.dir, 'go.sock')), 200, 'the Go daemon serves on');
  } finally {
    await stop(go);
    await rm(w.dir, { recursive: true, force: true });
  }
});

test('a live TS station holds the data dir: the Go daemon refuses it; after a kill -9 of the station the Go daemon starts', T, async () => {
  const w = await world();
  const ts = engine('ts', w, join(w.dir, 'ts.sock'));
  try {
    await serving(ts, join(w.dir, 'ts.sock'));
    const go = engine('go', w, join(w.dir, 'go.sock'));
    const code = await Promise.race([go.exit, new Promise<'served'>((r) => setTimeout(() => r('served'), 15_000))]);
    if (code === 'served') await stop(go);
    assert.notEqual(code, 'served', `the Go daemon must refuse a data dir a live station holds: ${go.stderr()}`);
    assert.match(go.stderr(), new RegExp(`another daemon \\(pid ${ts.child.pid}\\).*holds the data-dir lock`));
    ts.child.kill('SIGKILL');
    await ts.exit;
    // the kernel ends the lock with the station (its holder's pipe breaks): the next engine takes the data dir
    const go2 = engine('go', w, join(w.dir, 'go2.sock'));
    try {
      await serving(go2, join(w.dir, 'go2.sock'));
      assert.equal(await stop(go2), 0, go2.stderr());
    } finally {
      await stop(go2);
    }
  } finally {
    await stop(ts);
    await rm(w.dir, { recursive: true, force: true });
  }
});
