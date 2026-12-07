// rounds.test.ts — one analysis round per ticket across machines (rounds.ts over the fake AIHub's `analysis` lease).
// Two stations are two Worlds — their own data dir, queue file, task manager and machine identity — on ONE fake AIHub.
// Expectations come from the ticket: only one registration wins and the loser is told the winner's machine and round,
// with nothing of its own queued, spawned or written; a round the holder stops renewing lapses at 300 s and the next
// redo registers; the lapsed round's late write is refused with the ticket byte-identical; an older AIHub is refused
// outright. The round clock is the hub's (no sleeps on it); renewals are ticked by hand.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analysisRedoRequestID } from '@polyforge/pf-core/workflow';
import { Hub, T, World, roundTTLms, waitFor } from './fixtures.ts';

const body = '## 背景\n\nthe ticket body\n\n## 分析\n\n### 1. 改动范围\n\n- old draft\n\n## Acceptance\n\n- AC1 x — carried by build\n';
const fresh = '## 背景\n\nthe body before the write\n\n## Acceptance\n\n- AC1 x — carried by build\n';

function redo(w: World, wi: string) {
  return w.req('POST', '/analysis/redo', JSON.stringify({ work_item_id: wi, project: 'proj' }));
}

/** Two stations, machines m_a and m_b, on one hub with a pinned round clock. */
async function twoStations(): Promise<[Hub, World, World]> {
  const hub = new Hub();
  hub.clockMs = Date.parse('2026-12-07T09:00:00Z');
  const a = await new World({ hub, machine: 'm_a' }).start();
  const b = await new World({ hub, machine: 'm_b' }).start();
  return [hub, a, b];
}

function patches(hub: Hub, wi: string): number {
  return hub.calls.filter((c) => c.method === 'PATCH' && c.path === '/api/v1/work-items/' + wi).length;
}

test('two stations redo one ticket at once: one round wins, the other is refused naming its machine and round', T, async () => {
  const [hub, a, b] = await twoStations();
  try {
    for (let i = 0; i < 10; i++) {
      const wi = `wi_race_${i}`;
      hub.ticket(wi, body);
      const [ra, rb] = await Promise.all([redo(a, wi), redo(b, wi)]);
      const won = ra.code === 200 ? ra : rb;
      const lost = ra.code === 200 ? rb : ra;
      const winner = ra.code === 200 ? a : b;
      const loser = ra.code === 200 ? b : a;
      assert.equal(won.code, 200, `${wi}: one redo must win: ${ra.body} | ${rb.body}`);
      assert.equal(lost.code, 409, `${wi}: the other must be refused: ${lost.body}`);
      const round = hub.roundOf(wi)!;
      assert.equal(round.requestID, won.json.request_id, 'the winning redo holds the round');
      assert.ok(lost.json.detail.includes('held by machine ' + round.machine) && lost.json.detail.includes(round.requestID), lost.json.detail);
      assert.equal(round.machine, winner === a ? 'm_a' : 'm_b');
      // the loser: nothing queued, nothing spawned, no ticket write (the one PATCH is the winner's marker)
      assert.equal(loser.queueIDs().includes(wi), false);
      assert.equal((await loser.tasksOf(wi)).length, 0);
      assert.equal(patches(hub, wi), 1);
      assert.equal(analysisRedoRequestID(hub.content(wi)).id, won.json.request_id);
    }
  } finally {
    await a.dispose();
    await b.dispose();
  }
});

test("a create-time analysis on one station refuses the other station's redo, and holds its round while queued", T, async () => {
  const [hub, a, b] = await twoStations();
  try {
    await a.fill(2); // the lane is full: the analysis waits queued, its round held
    hub.ticket('wi_create', fresh);
    const res = await a.enqueue('wi_create');
    assert.equal(res.state, 'queued');
    const round = hub.roundOf('wi_create')!;
    assert.equal(round.machine, 'm_a');
    // the queued request is renewed past the 300 s a dead holder would have
    hub.clockMs! += roundTTLms - 1000;
    await a.face.rounds.tick();
    hub.clockMs! += roundTTLms - 1000;
    const before = { content: hub.content('wi_create'), updated: hub.tickets.get('wi_create')!.updatedAt };
    const r = await redo(b, 'wi_create');
    assert.equal(r.code, 409, r.body);
    assert.ok(r.json.detail.includes('held by machine m_a') && r.json.detail.includes(round.requestID), r.json.detail);
    assert.deepEqual({ content: hub.content('wi_create'), updated: hub.tickets.get('wi_create')!.updatedAt }, before);
    assert.equal(b.queueIDs().length, 0);
  } finally {
    await a.dispose();
    await b.dispose();
  }
});

test('a round its holder stops renewing lapses at 300 s; the lapsed task’s late write is refused, the ticket unchanged', T, async () => {
  const [hub, a, b] = await twoStations();
  try {
    const task = await a.analysisTask('wi_lapse', fresh);
    const r1 = hub.roundOf('wi_lapse')!;
    assert.equal(r1.machine, 'm_a');
    // m_a stops renewing (no tick). One millisecond before the expiry m_b is still refused …
    hub.clockMs! += roundTTLms - 1;
    hub.ticket('wi_lapse', body, { updatedAt: hub.freshStamp() }); // give the redo an old section to archive
    const early = await redo(b, 'wi_lapse');
    assert.equal(early.code, 409, early.body);
    // … at the expiry it registers a new round
    hub.clockMs! += 1;
    const late = await redo(b, 'wi_lapse');
    assert.equal(late.code, 200, late.body);
    const r2 = hub.roundOf('wi_lapse')!;
    assert.equal(r2.machine, 'm_b');
    assert.notEqual(r2.requestID, r1.requestID);
    // m_a's task writes after the takeover: refused at the AIHub, never retried, the ticket byte-identical
    const before = { content: hub.content('wi_lapse'), updated: hub.tickets.get('wi_lapse')!.updatedAt };
    const n = patches(hub, 'wi_lapse');
    const w = await a.probeWrite(task, '### 1. 改动范围\n\n- the lapsed round writes\n');
    assert.equal(w.code, 409, w.body);
    assert.ok(w.body.includes('no longer current'), w.body);
    assert.equal(patches(hub, 'wi_lapse'), n + 1, 'one fenced attempt, no CAS retry');
    assert.deepEqual({ content: hub.content('wi_lapse'), updated: hub.tickets.get('wi_lapse')!.updatedAt }, before);
    // and the next write is refused here, without a request
    const again = await a.probeWrite(task, '### 1. 改动范围\n\n- again\n');
    assert.equal(again.code, 409, again.body);
    assert.equal(patches(hub, 'wi_lapse'), n + 1);
  } finally {
    await a.dispose();
    await b.dispose();
  }
});

test('the round ends with its task; a round the station no longer needs is released by the next tick', T, async () => {
  const hub = new Hub();
  const w = await new World({ hub }).start();
  try {
    const task = await w.analysisTask('wi_done', fresh);
    assert.ok(hub.roundOf('wi_done'));
    const ok = await w.probeWrite(task, '### 1. 改动范围\n\n- a draft\n');
    assert.equal(ok.code, 200, ok.body);
    w.runner.release();
    await waitFor('the task completed', async () => (await w.tasks.show(task)).state === 'completed');
    await waitFor('the round released', () => hub.roundOf('wi_done') === undefined);
    // a round nobody uses (no request, no redo being prepared, no task) goes on the next tick
    hub.ticket('wi_idle', fresh);
    await w.face.rounds.register('wi_idle', 'ana_0000000000000001');
    assert.ok(hub.roundOf('wi_idle'));
    await w.face.rounds.tick();
    assert.equal(hub.roundOf('wi_idle'), undefined);
  } finally {
    await w.dispose();
  }
});

test('a restarted station releases the rounds it journaled and registers its replayed request again', T, async () => {
  const hub = new Hub();
  const w1 = await new World({ hub }).start();
  let w2: World | null = null;
  try {
    await w1.fill(2);
    hub.ticket('wi_restart', fresh);
    assert.equal((await w1.enqueue('wi_restart')).state, 'queued');
    const r1 = hub.roundOf('wi_restart')!;
    await w1.close(); // the round stays held: its token is gone with the process
    assert.equal(hub.roundOf('wi_restart')?.requestID, r1.requestID);
    w2 = await new World({ hub, dataDir: w1.dataDir, ws: w1.ws, wf: w1.wf }).start();
    await w2.face.dispatch();
    await waitFor('the replayed analysis spawned', async () => (await w2!.tasksOf('wi_restart')).length === 1);
    const r2 = hub.roundOf('wi_restart')!;
    assert.notEqual(r2.requestID, r1.requestID, 'a new round replaces the one whose token was lost');
    assert.equal(r2.machine, 'm_test');
  } finally {
    await w2?.dispose();
    w1.runner.release();
    await w1.dispose();
  }
});

test('an AIHub that predates analysis rounds: redo is refused and a create is not scheduled — upgrade the AIHub first', T, async () => {
  const hub = new Hub();
  hub.refuseRounds = 'LEASE_SESSION_NOT_HELD';
  const w = await new World({ hub }).start();
  try {
    hub.ticket('wi_old_redo', body);
    const before = hub.content('wi_old_redo');
    const r = await redo(w, 'wi_old_redo');
    assert.equal(r.code, 409, r.body);
    assert.ok(r.json.detail.includes('upgrade the AIHub first'), r.json.detail);
    assert.equal(hub.content('wi_old_redo'), before);
    hub.ticket('wi_old_create', fresh);
    const c = await w.enqueue('wi_old_create');
    assert.equal(c.state, 'failed');
    assert.ok(c.detail!.includes('upgrade the AIHub first'), c.detail);
    assert.equal(w.queueIDs().length, 0);
    assert.equal((await w.tasks.list()).length, 0);
  } finally {
    await w.dispose();
  }
});
