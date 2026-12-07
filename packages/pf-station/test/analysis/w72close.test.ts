// w72close.test.ts — W72 (GATE-3C batch3c/report.md:22) on the analysis face, raced for real (polyforge#286 dev.29
// E7). Go checked ShuttingDown once at the walk's entry and spawned later (analysis_queue.go:395 → :477); its Spawn
// never refused, so a task could start after the shutdown began, and its terminal writes (the comment, the re-queue)
// could land after Shutdown returned — beside the test's TempDir removal. Here, 100 rounds race enqueue requests,
// dispatch ticks and freed slots against the station's latch and the face's close() at random offsets (a seeded
// PRNG; the seed is printed), and pin:
//   1. no task is admitted once the latch is set;
//   2. every request is answered scheduled, queued or — once the face closed — DAEMON-410; none is lost: an accepted
//      request's ticket has a finished task, or its entry is in the queue file the next start loads;
//   3. after close() resolved, no file in the data dir changes (contents, sizes, mtimes, no new entry, no fs event),
//      while late requests and ticks keep arriving.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync, watch } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { AnalysisFace } from '../../src/analysis/index.ts';
import { T, World, sleep } from './fixtures.ts';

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

/** Every entry under dir (recursively) with its bytes, size and mtime. */
function snapshot(dir: string, rel = ''): string {
  return readdirSync(join(dir, rel))
    .sort()
    .map((n) => {
      const p = join(rel, n);
      const st = statSync(join(dir, p), { bigint: true });
      const body = st.isFile() ? readFileSync(join(dir, p), 'utf8') : '<dir>\n' + snapshot(dir, p);
      return `${p} ${st.size} ${st.mtimeNs} ${body}`;
    })
    .join('\n');
}

const ROUNDS = 100;
const TICKETS = 6;

test(`W72: ${ROUNDS} rounds of enqueue / tick / freed slots raced against the shutdown — no task after the latch, no write after close, nothing lost`, { timeout: 300_000 }, async () => {
  const seed = Number(process.env.W72_SEED ?? Date.now() % 1_000_000);
  console.log(`# W72 seed ${seed}`);
  const rand = prng(seed);
  const delay = (maxMs: number) => sleep(Math.floor(rand() * maxMs));
  const stats = { scheduled: 0, queued: 0, refused: 0, requeued: 0 };
  for (let round = 0; round < ROUNDS; round++) {
    const w = await new World().start();
    try {
      const admittedAfterLatch: string[] = [];
      // the manager's admission point (a slot taken, the record about to exist), observed
      w.onAdmitted = (wi) => {
        if (w.shuttingDown) admittedAfterLatch.push(`round ${round}: ${wi}`);
      };
      for (let i = 0; i < TICKETS; i++) w.hub.ticket(`wi_${i}`, '## 背景\n\nx\n');
      w.hub.leaseDelayMs = 15; // the round's registration is an AIHub round trip before any spawn
      await w.fill(Math.floor(rand() * 3));
      const answers = new Map<string, { state: string; detail?: string }>();
      let closed = false;
      const late: Promise<void>[] = [];
      const jobs: Promise<void>[] = [];
      let firstAnswered!: () => void;
      const firstAnswer = new Promise<void>((r) => (firstAnswered = r));
      for (let i = 0; i < TICKETS; i++) {
        jobs.push(
          (async () => {
            await delay(40); // spread past the first answer: later requests meet the latch and the closed face
            const wi = `wi_${i}`;
            answers.set(wi, await w.enqueue(wi));
            firstAnswered();
          })(),
        );
      }
      jobs.push((async () => (await delay(6), w.runner.release()))());
      jobs.push(
        (async () => {
          while (!closed) {
            await w.face.dispatch();
            await sleep(1);
          }
        })(),
      );
      let after = '';
      const events: string[] = [];
      jobs.push(
        (async () => {
          // the latch races the requests still in flight once the first is answered: a request registers its round
          // (an AIHub round trip) before it can spawn, so a latch on a fixed clock would beat every spawn under load
          await firstAnswer;
          await delay(8);
          w.shuttingDown = true;
          await delay(3);
          await w.face.close();
          closed = true;
          after = snapshot(w.dataDir);
          const watcher = watch(w.dataDir, { recursive: true }, (ev, name) => events.push(`${ev} ${name}`));
          for (let i = 0; i < 3; i++) {
            late.push(
              (async () => {
                const r = await w.enqueue(`wi_${i}`);
                assert.equal(r.state, 'failed');
                assert.equal(r.detail, 'daemon is shutting down (DAEMON-410)');
                const redo = await w.req('POST', '/analysis/redo', JSON.stringify({ work_item_id: `wi_${i}` }));
                assert.equal(redo.code, 410, redo.body);
              })(),
            );
          }
          await w.face.dispatch();
          await Promise.all(late);
          await sleep(30);
          watcher.close();
        })(),
      );
      await Promise.all(jobs);
      // 3. no write after close
      assert.deepEqual(events, [], `round ${round}: fs events after close`);
      assert.equal(snapshot(w.dataDir), after, `round ${round}: the data dir changed after close`);
      // 1. no task admitted once the latch was set
      assert.deepEqual(admittedAfterLatch, [], `round ${round}`);
      // 2. nothing lost: the next start's queue plus the finished tasks cover every accepted request
      // the next start: load() also starts its analysis rounds, whose first tick releases what this run journaled —
      // closed before the World's directory goes, so that write never races the removal
      const next = new AnalysisFace({ ...w.face.ports, log: () => {} });
      await next.load();
      const replay = new Set(next.queue.entries().map((e) => e.work_item_id));
      await next.close();
      const tasks = await w.tasks.list();
      for (const [wi, a] of answers) {
        if (a.state === 'scheduled') stats.scheduled++;
        else if (a.state === 'queued') stats.queued++;
        else {
          stats.refused++;
          assert.equal(a.detail, 'daemon is shutting down (DAEMON-410)', `round ${round} ${wi}: ${JSON.stringify(a)}`);
          continue;
        }
        const done = tasks.some((t) => t.spec.analysis_of === wi && t.state === 'completed');
        assert.ok(done || replay.has(wi), `round ${round}: ${wi} answered ${a.state} but has neither a completed task nor a queued entry (seed ${seed})`);
        if (replay.has(wi) && tasks.some((t) => t.spec.analysis_of === wi && t.state === 'interrupted')) stats.requeued++;
      }
      for (const t of tasks) assert.notEqual(t.state, 'running', `round ${round}: ${t.id} still running after close`);
    } finally {
      await w.dispose();
    }
  }
  console.log(`# W72 answers: ${JSON.stringify(stats)}`);
  assert.ok(stats.scheduled > 0 && stats.queued > 0, `the race must reach both paths: ${JSON.stringify(stats)}`);
});
