// queryloop.test.ts — the holder's long-poll (polyforge#286 dev.29 E3; Go internal/polyforge/daemon/query.go
// queryLoop/answerQuery). Go has no test of the loop itself (query_test.go covers its readers); these pin its
// contract as E5/E6 start it: no face → returns at once; each inbox batch is answered query by query with the
// holder's own snapshot (raw JSON) or artifact, a failure as its envelope; a failing inbox is retried; an abort ends
// the loop even while a long poll is in flight.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { decode, protocol, type api } from '@polyforge/pf-core/contract';
import { AihubError } from '@polyforge/pf-core/aihub';
import { queryLoop, type WatchFace } from '../../src/watch/index.ts';
import { T, fakeCell, fakeHub, fakeRT, jobInfo, tempDir, testFns, workItem } from './fixtures.ts';

/** A machine face whose inbox hands out the batches in order, then long-polls until the test aborts. */
function scriptedFace(batches: (api.MachineQuery[] | Error)[]) {
  const answers: { id: string; body: api.QueryAnswerBody }[] = [];
  let polls = 0;
  let release: () => void = () => {};
  const parked = new Promise<void>((r) => (release = r));
  const face: WatchFace = {
    async inbox(faces, waitMs) {
      assert.equal(faces, 'queries');
      assert.equal(waitMs, 25_000);
      const b = batches[polls++];
      if (b === undefined) {
        await parked; // the long poll in flight
        return { queries: [], messages: [] };
      }
      if (b instanceof Error) throw b;
      return { queries: b, messages: [] };
    },
    async answerQuery(qid, body) {
      answers.push({ id: qid, body });
    },
    async progressQuery() {
      throw new Error('the holder loop never relays');
    },
  };
  return { face, answers, polls: () => polls, release };
}

async function until(cond: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('condition not reached');
    await new Promise((r) => setTimeout(r, 5));
  }
}

test('queryLoop: a Cell without a machine face returns at once', T, async () => {
  await queryLoop(fakeCell({ face: () => null }), new AbortController().signal, { fns: testFns() });
});

test('queryLoop: answers progress and artifact queries from the holder, a refusal as its envelope; abort ends the parked poll', T, async (t) => {
  const capDir = await tempDir(t);
  await mkdir(join(capDir, 'artifacts'), { recursive: true });
  await writeFile(join(capDir, 'artifacts', 'handoff.md'), 'done\n');
  const s = scriptedFace([
    [
      { id: 'q1', kind: 'progress', work_item: 'wi_held' },
      { id: 'q2', kind: 'artifact', work_item: 'wi_held', artifact_path: 'handoff.md' },
      { id: 'q3', kind: 'progress', work_item: 'wi_other' },
    ],
  ]);
  const cell = fakeCell({
    machineID: 'mach_holder',
    rt: fakeRT([jobInfo({ workItem: 'wi_held', slug: 'proj#3', capsuleDir: capDir })]),
    hub: fakeHub([workItem({ id: 'wi_held', slug: 'proj#3' }), workItem({ id: 'wi_other', slug: 'proj#4' })]),
    statusJobs: async () => [{ work_item_id: 'wi_held', slug: 'proj#3', status: 'running' }],
    face: () => s.face,
    faceAvailable: () => true,
  });
  const ac = new AbortController();
  const loop = queryLoop(cell, ac.signal, { fns: testFns() });
  await until(() => s.answers.length === 3 && s.polls() === 2);
  ac.abort();
  await loop; // returns although the second long poll is still parked
  s.release();

  const [a1, a2, a3] = s.answers;
  assert.equal(a1!.id, 'q1');
  assert.equal(a1!.body.holder_machine, 'mach_holder');
  const snap = decode(protocol.WatchSnapshot, (a1!.body.snapshot as { text: string }).text);
  assert.equal(snap.work_item, 'wi_held');
  assert.equal(snap.known, true);
  assert.equal(snap.job?.status, 'running');
  assert.equal(a2!.id, 'q2');
  assert.equal(Buffer.from(a2!.body.artifact!.content as Uint8Array).toString(), 'done\n');
  assert.equal(a2!.body.artifact!.path, 'handoff.md');
  assert.equal(a3!.id, 'q3');
  assert.deepEqual(a3!.body.error, { code: 'CORE-404', detail: 'work item wi_other is not held by machine mach_holder' });
  assert.equal(a3!.body.snapshot, undefined);
});

test('queryLoop: a failing inbox is retried after a second, the streak logged once', T, async () => {
  const s = scriptedFace([new AihubError('CORE-503', 'down'), new AihubError('CORE-503', 'down'), [{ id: 'q9', kind: 'progress', work_item: 'wi_x' }]]);
  const logged: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    logged.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  const ac = new AbortController();
  try {
    const loop = queryLoop(fakeCell({ face: () => s.face, faceAvailable: () => true }), ac.signal, { fns: testFns() });
    await until(() => s.answers.length === 1);
    ac.abort();
    await loop;
    s.release();
  } finally {
    process.stderr.write = write;
  }
  assert.deepEqual(logged, ['daemon: machine query inbox: CORE-503: down (retrying)\n']);
  assert.equal(s.answers[0]!.body.error?.code, 'CORE-404');
});

test('queryLoop: an abort during the retry pause ends the loop at once', T, async () => {
  const s = scriptedFace([new Error('connection refused')]);
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    const ac = new AbortController();
    const loop = queryLoop(fakeCell({ face: () => s.face, faceAvailable: () => true }), ac.signal, { fns: testFns() });
    await until(() => s.polls() === 1);
    const t0 = Date.now();
    ac.abort();
    await loop;
    assert.ok(Date.now() - t0 < 500, 'the pause is abortable');
    assert.equal(s.polls(), 1);
  } finally {
    process.stderr.write = write;
  }
});
