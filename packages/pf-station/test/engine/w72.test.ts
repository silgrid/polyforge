// w72 (polyforge#286 dev.29 E6; GATE-3C batch3c/report.md:22): the station's shutdown raced against new work, 100
// rounds. Each round starts a real station (the dev entry in a child process, a hermetic environment, an AIHub
// address nothing listens on: a claim is then accepted as queued and persisted, and the dispatcher retries it), fires
// claims and an auto switch at it every few ms and SIGTERMs it at a random offset (a seeded PRNG; the seed is
// printed). Pinned per round:
//   1. once the shutdown latch is set — observed as the Cell's "daemon: shutdown:" stderr line, written in the same
//      synchronous step as the latch — no request sent afterwards is accepted (DAEMON-410, or the socket is gone);
//   2. none is lost: every claim answered accepted is in the submit queue file the next start replays;
//   3. the station ends 0 within its bound, and nothing writes its data dir after it ended.
// Go checked the latch once at an entry and could still admit work behind it (analysis_queue.go:395, shutdown.go:61);
// the face-level race of the analysis queue and the task manager is E7's w72close.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { request } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAIN = fileURLToPath(new URL('../../../../apps/station/src/main.ts', import.meta.url));
const WORKFLOWS = fileURLToPath(new URL('../../../../workflows', import.meta.url));
const ROUNDS = 100;
const PARALLEL = 4;

/** mulberry32: a small seeded PRNG. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Answer {
  wi: string;
  afterLatch: boolean;
  status: number;
  body: string;
  err: string;
}

function post(sock: string, path: string, body: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: sock, path, method: 'POST', headers: { Connection: 'close', 'Content-Type': 'application/json' } }, (res) => {
      let b = '';
      res.on('data', (d: Buffer) => (b += d.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** Every entry under dir with its size and mtime (the data dir's write footprint). */
async function footprint(dir: string, rel = ''): Promise<string[]> {
  const out: string[] = [];
  let names: string[];
  try {
    names = (await readdir(join(dir, rel))).sort();
  } catch {
    return out;
  }
  for (const n of names) {
    const p = join(rel, n);
    const st = await stat(join(dir, p), { bigint: true });
    out.push(`${p} ${st.size} ${st.mtimeNs}`);
    if (st.isDirectory()) out.push(...(await footprint(dir, p)));
  }
  return out;
}

/** Totals over every round: the race really ran (accepted claims before the latch, refused ones behind it). */
const totals = { accepted: 0, afterLatch: 0, refusedAfterLatch: 0 };

async function round(n: number, rnd: () => number): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'pf-e6-w72-'));
  try {
    const home = join(dir, 'home');
    const ws = join(dir, 'ws');
    await mkdir(home, { recursive: true });
    await mkdir(ws, { recursive: true });
    await writeFile(join(dir, 'cli.toml'), `[workspace."${ws}"]\nprojects = ["p"]\n`, { mode: 0o600 });
    const sock = join(dir, 'd.sock');
    const dataDir = join(dir, 'data');
    const child = spawn(process.execPath, ['--conditions=source', MAIN, '--socket', sock, '--data-dir', dataDir, '--config', join(dir, 'cli.toml'),
      '--server', 'http://127.0.0.1:9', '--api-key', 'k-w72', '--machine-id', 'm-w72', '--workflows-dir', WORKFLOWS, '--pi-bin', '/nonexistent/pi',
      '--claude-bin', '/nonexistent/claude', '--heartbeat-every', '0'], { env: { HOME: home, PATH: process.env.PATH ?? '/usr/bin:/bin' }, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    let latched = false;
    child.stderr!.on('data', (b: Buffer) => {
      stderr += b.toString();
      if (stderr.includes('daemon: shutdown: cause=')) latched = true;
    });
    const exit = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
    let exited = false;
    void exit.then(() => (exited = true));
    try {
      for (const until = Date.now() + 30_000; ; ) {
        try {
          await post(sock, '/ops/config', '{"auto":false}');
          break;
        } catch {
          if (exited || Date.now() > until) throw new Error(`round ${n}: the station never served: ${stderr}`);
          await new Promise((r) => setTimeout(r, 20));
        }
      }
      const answers: Promise<Answer>[] = [];
      const killAt = Date.now() + Math.floor(rnd() * 200);
      let i = 0;
      let killed = false;
      while (!exited) {
        if (!killed && Date.now() >= killAt) {
          killed = true;
          child.kill('SIGTERM');
        }
        const wi = `wi_w72r${String(n).padStart(3, '0')}n${String(i++).padStart(4, '0')}`.slice(0, 15);
        const afterLatch = latched;
        answers.push(post(sock, `/jobs/${wi}/claim`, '{}').then(
          (a) => ({ wi, afterLatch, status: a.status, body: a.body, err: '' }),
          (e: Error) => ({ wi, afterLatch, status: 0, body: '', err: e.message }),
        ));
        if (i % 7 === 0) void post(sock, '/ops/config', '{"auto":true}').catch(() => {});
        await new Promise((r) => setTimeout(r, 2 + Math.floor(rnd() * 3)));
        if (i > 4000) throw new Error(`round ${n}: the station never ended: ${stderr}`);
      }
      const code = await exit;
      assert.equal(code, 0, `round ${n}: exit ${code}: ${stderr}`);
      const all = await Promise.all(answers);
      const accepted = all.filter((a) => a.status === 200 && a.body.includes('"accepted":true'));
      totals.accepted += accepted.length;
      for (const a of all) {
        if (a.afterLatch) totals.afterLatch++;
        if (a.afterLatch && a.status !== 0) totals.refusedAfterLatch++;
        if (a.afterLatch) assert.ok(!(a.status === 200 && a.body.includes('"accepted":true')), `round ${n}: ${a.wi} accepted after the latch: ${a.body}`);
        if (a.afterLatch && a.status !== 0) assert.match(a.body, /DAEMON-410|shutting down/, `round ${n}: ${a.wi} after the latch: ${a.status} ${a.body}`);
      }
      // none lost: the next start replays every accepted claim
      const qfile = join(dataDir, 'cells', 'default', 'submit-queue.json');
      const queued = await readFile(qfile, 'utf8').catch(() => '');
      for (const a of accepted) assert.ok(queued.includes(a.wi), `round ${n}: accepted ${a.wi} is not in the submit queue`);
      // nothing writes the data dir once the station ended
      const before = await footprint(dataDir);
      await new Promise((r) => setTimeout(r, 300));
      assert.deepEqual(await footprint(dataDir), before, `round ${n}: the data dir changed after the station ended`);
    } finally {
      if (!exited) child.kill('SIGKILL');
      await exit;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test(`W72: ${ROUNDS} rounds of shutdown against new work — nothing admitted behind the latch, nothing lost, nothing written after the end`, { timeout: 600_000 }, async () => {
  const seed = Number(process.env.E6_W72_SEED ?? Date.now() % 2 ** 31);
  console.log(`E6 W72 seed ${seed}`);
  const rnd = prng(seed);
  let next = 0;
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    while (next < ROUNDS) await round(next++, rnd);
  }));
  console.log(`E6 W72 totals ${JSON.stringify(totals)}`);
  assert.ok(totals.accepted > 0 && totals.refusedAfterLatch > 0, `the race never ran both sides: ${JSON.stringify(totals)}`);
});
