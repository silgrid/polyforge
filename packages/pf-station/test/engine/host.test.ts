// host (polyforge#286 dev.29 E6, F20): a real station process — the dev entry under `node --conditions=source`, a
// hermetic environment (HOME, XDG_* and the data dir in a fresh temp dir; no process.env inherited), an AIHub
// address nothing listens on — answers GET /status on its socket, refuses a second station on the same data dir,
// and ends 0 on SIGTERM. Run it in a network namespace (tools/netns-run.sh).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { request } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultMaxConcurrentJobs } from '@polyforge/pf-core/config';

const T = { timeout: 60_000 };
const MAIN = fileURLToPath(new URL('../../src/main.ts', import.meta.url));
const WORKFLOWS = fileURLToPath(new URL('../../../../workflows', import.meta.url));

interface World {
  dir: string;
  sock: string;
  dataDir: string;
  workspace: string;
  config: string;
  env: Record<string, string>;
}

async function world(): Promise<World> {
  const dir = await mkdtemp(join(tmpdir(), 'pf-e6-'));
  const home = join(dir, 'home');
  const workspace = join(dir, 'ws');
  await mkdir(home, { recursive: true });
  await mkdir(workspace, { recursive: true });
  const config = join(dir, 'cli.toml');
  await writeFile(config, `[workspace."${workspace}"]\nprojects = ["p"]\n`, { mode: 0o600 });
  return {
    dir,
    sock: join(dir, 'd.sock'),
    dataDir: join(dir, 'data'),
    workspace,
    config,
    env: { HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'), PATH: process.env.PATH ?? '/usr/bin:/bin' },
  };
}

function flags(w: World, sock = w.sock): string[] {
  return ['--socket', sock, '--data-dir', w.dataDir, '--config', w.config, '--server', 'http://127.0.0.1:9', '--api-key', 'k-e6',
    '--machine-id', 'm-e6', '--workflows-dir', WORKFLOWS, '--pi-bin', '/nonexistent/pi', '--claude-bin', '/nonexistent/claude', '--heartbeat-every', '0'];
}

interface Run {
  child: ChildProcess;
  exit: Promise<number | null>;
  stderr(): string;
}

function station(w: World, argv: string[], extraEnv: Record<string, string> = {}): Run {
  const child = spawn(process.execPath, ['--conditions=source', MAIN, ...argv], { env: { ...w.env, ...extraEnv }, cwd: w.dir, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  child.stderr!.on('data', (b: Buffer) => (err += b.toString()));
  const exit = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  return { child, exit, stderr: () => err };
}

function get(sock: string, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: sock, path, method: 'GET', headers: { Connection: 'close' } }, (res) => {
      let body = '';
      res.on('data', (b: Buffer) => (body += b.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function waitStatus(r: Run, sock: string, ms = 30_000): Promise<{ status: number; body: string }> {
  const until = Date.now() + ms;
  let exited = false;
  void r.exit.then(() => (exited = true));
  for (;;) {
    try {
      return await get(sock, '/status');
    } catch {
      if (exited) throw new Error(`the station exited during startup: ${r.stderr()}`);
      if (Date.now() > until) throw new Error(`the station never answered: ${r.stderr()}`);
      await new Promise((res) => setTimeout(res, 50));
    }
  }
}

async function stop(r: Run): Promise<number | null> {
  if (r.child.exitCode === null && r.child.signalCode === null) r.child.kill('SIGTERM');
  return r.exit;
}

test('a station answers GET /status on its socket, and SIGTERM ends it 0', T, async () => {
  const w = await world();
  const r = station(w, flags(w));
  try {
    const res = await waitStatus(r, w.sock);
    assert.equal(res.status, 200, res.body);
    const doc = JSON.parse(res.body);
    assert.equal(doc.machine_id, 'm-e6');
    assert.equal(doc.auto, false);
    assert.equal(doc.shutting_down, false);
    assert.deepEqual(doc.workspaces, [w.workspace]);
    assert.deepEqual(doc.jobs, []);
    // no max_concurrent_jobs anywhere: the cap is the host's resource default (the station is this same host)
    assert.equal(doc.queue.max_concurrent, defaultMaxConcurrentJobs());
    assert.equal(doc.queue.max_configured, defaultMaxConcurrentJobs());
    assert.equal(doc.workflows_dir, WORKFLOWS);
    assert.equal(doc.cells[0].profile, 'default');
    assert.equal(doc.tasks.limit > 0, true);
    assert.equal((await stat(w.sock)).isSocket(), true);
    assert.equal(await stop(r), 0, r.stderr());
    await assert.rejects(stat(w.sock), 'the socket is gone after the shutdown');
  } finally {
    await stop(r);
    await rm(w.dir, { recursive: true, force: true });
  }
});

test('a second station on the same data dir is refused; the first serves on', T, async () => {
  const w = await world();
  const first = station(w, flags(w));
  try {
    await waitStatus(first, w.sock);
    const second = station(w, flags(w, join(w.dir, 'd2.sock')));
    assert.notEqual(await second.exit, 0);
    assert.match(second.stderr(), /data-dir lock|another daemon/);
    assert.equal((await get(w.sock, '/status')).status, 200);
  } finally {
    await stop(first);
    await rm(w.dir, { recursive: true, force: true });
  }
});

test('usage errors exit 2; inside a workflow step the station refuses (exit 1)', T, async () => {
  const w = await world();
  try {
    const bad = station(w, ['--no-such-flag']);
    assert.equal(await bad.exit, 2);
    assert.match(bad.stderr(), /flag provided but not defined: -no-such-flag/);
    const inStep = station(w, flags(w), { PF_WI_ID: 'wi_x', PF_DAEMON_ID: 'm-x' });
    assert.equal(await inStep.exit, 1);
    assert.match(inStep.stderr(), /refused inside a workflow step/);
  } finally {
    await rm(w.dir, { recursive: true, force: true });
  }
});

test('an unreadable runtime state refuses the start for an operator (exit 78), the socket never bound', T, async () => {
  const w = await world();
  try {
    const cell = join(w.dataDir, 'cells', 'default');
    await mkdir(cell, { recursive: true });
    await writeFile(join(w.dataDir, 'layout-version'), 'cells-v1\n');
    await writeFile(join(cell, 'runtime-state.json'), '{"jobs": [unparsable');
    const r = station(w, flags(w));
    assert.equal(await r.exit, 78, r.stderr());
    assert.match(r.stderr(), /restart reconciliation failed/);
    await assert.rejects(stat(w.sock), 'no socket was bound');
  } finally {
    await rm(w.dir, { recursive: true, force: true });
  }
});

/** Whether another process could take the data-dir lock now (flock(1), non-blocking). */
function lockFree(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const c = spawn('flock', ['-n', '-E', '75', path, 'true'], { stdio: 'ignore' });
    c.on('exit', (code) => resolve(code === 0));
  });
}

test('the data-dir lock: a kill -9 ends it with the station (crash equals shutdown), the next start takes it; a clean end releases it', T, async () => {
  const w = await world();
  try {
    const lock = join(w.dataDir, 'daemon.lock');
    const first = station(w, flags(w));
    await waitStatus(first, w.sock);
    assert.equal(await lockFree(lock), false, 'a serving station holds the lock');
    assert.equal((await readFile(lock, 'latin1')).trim(), String(first.child.pid), 'the pid stamp names the holder');
    first.child.kill('SIGKILL');
    await first.exit;
    const second = station(w, flags(w));
    try {
      assert.equal((await waitStatus(second, w.sock)).status, 200, second.stderr());
      assert.equal((await readFile(lock, 'latin1')).trim(), String(second.child.pid));
      assert.equal(await stop(second), 0, second.stderr());
      assert.equal(await lockFree(lock), true, 'a clean shutdown releases the lock');
    } finally {
      await stop(second);
    }
  } finally {
    await rm(w.dir, { recursive: true, force: true });
  }
});

test('the data-dir lock: a live holder refuses the start naming its pid; nothing is served', T, async () => {
  const w = await world();
  await mkdir(w.dataDir, { recursive: true });
  const lock = join(w.dataDir, 'daemon.lock');
  await writeFile(lock, `${process.pid}\n`, { mode: 0o600 });
  const holder = spawn('flock', [lock, 'sleep', '60'], { stdio: 'ignore' });
  try {
    for (let i = 0; i < 100 && (await lockFree(lock)); i++) await new Promise((r) => setTimeout(r, 20));
    const r = station(w, flags(w));
    assert.equal(await r.exit, 1, r.stderr());
    assert.match(r.stderr(), new RegExp(`another daemon \\(pid ${process.pid}\\).*holds the data-dir lock .*daemon\\.lock`));
    await assert.rejects(stat(w.sock), 'no socket was bound');
  } finally {
    holder.kill('SIGKILL');
    await rm(w.dir, { recursive: true, force: true });
  }
});

function postJSON(sock: string, path: string, body: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: sock, path, method: 'POST', headers: { Connection: 'close', 'Content-Type': 'application/json' } }, (res) => {
      let b = '';
      res.on('data', (d: Buffer) => (b += d.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('the upgrade drain: an idle Host answers upgrading; new work is then refused DAEMON-409 naming only entries that exist', T, async () => {
  const w = await world();
  const r = station(w, flags(w));
  try {
    await waitStatus(r, w.sock);
    const d = await postJSON(w.sock, '/ops/drain', '{"upgrade":true}');
    assert.equal(d.status, 200, d.body);
    assert.deepEqual(Object.keys(JSON.parse(d.body)), ['detail', 'forced', 'upgrading']);
    const c = await postJSON(w.sock, '/jobs/wi_drainprobe01/claim', '{}');
    assert.equal(c.status, 409, c.body);
    assert.match(c.body, /DAEMON-409.*draining for an upgrade/);
    assert.match(c.body, /run the update again from Settings → 主机 → 「检查更新」, or restart the host container/);
    assert.doesNotMatch(c.body, /pf ops shutdown|pf daemon ensure/, 'no deleted verb is named');
    assert.equal(await stop(r), 0, r.stderr());
  } finally {
    await stop(r);
    await rm(w.dir, { recursive: true, force: true });
  }
});
