// redo.test.ts — POST /analysis/redo (polyforge#286 dev.29 E7; Go: internal/polyforge/daemon/analysis_redo_test.go,
// polyforge#233). The auto-pull wave itself is not this lane's (E4/E6): its half of the Go cases is pinned here through
// the face's redoBlocks, the one thing the wave asks.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { analysisRedoRequestID } from '../../src/index.ts';
import { analysisUnconfirmed, autoAnalysisMarker, confirmAnalysisSection } from '../../../contract/index.ts';
import { analysisPrompt, writeAnalysisSection } from '../../src/analysis/index.ts';
import { Hub, T, World, readQueue, waitFor, writeLane } from './fixtures.ts';

const body = '## 背景\n\nthe ticket body\n\n## 分析\n\n### 1. 改动范围\n\n- old draft\n\n## Acceptance\n\n- AC1 x — carried by build\n';

async function redo(w: World, wi: string) {
  return w.req('POST', '/analysis/redo', JSON.stringify({ work_item_id: wi, project: 'proj' }));
}

/** The AC3 "ticket unchanged" state: body, updated_at, task count, queue length. */
async function snapshot(w: World, wi: string) {
  const t = w.hub.tickets.get(wi)!;
  return { content: t.content, updated: t.updatedAt, tasks: (await w.tasks.list()).length, queue: w.queueIDs().length };
}

test('AnalysisRedoArchivesAndQueues: under a full lane the round archives, marks and persists its request', T, async () => {
  const w = await new World().start();
  try {
    await w.fill(2);
    w.hub.ticket('wi_redo_ok', body);
    const r = await redo(w, 'wi_redo_ok');
    assert.equal(r.code, 200, r.body);
    assert.equal(r.json.state, 'queued');
    assert.match(r.json.request_id, /^redo_[0-9a-f]{16}$/);
    assert.deepEqual(Object.keys(r.json), ['request_id', 'state'], 'Go map keys, sorted');
    const content = w.hub.content('wi_redo_ok');
    assert.ok(content.includes('## 历次分析') && content.includes('### 1. 改动范围\n\n- old draft'), content);
    assert.equal(analysisRedoRequestID(content).id, r.json.request_id);
    const entries = w.queueEntries();
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.work_item_id, 'wi_redo_ok');
    assert.equal(entries[0]!.redo_request_id, r.json.request_id);
    assert.equal((await w.tasksOf('wi_redo_ok')).length, 0);
  } finally {
    await w.dispose();
  }
});

test('AnalysisRedoDispatchesOneTaskWithBuildPrompt: one task, prompted by the create-time analysisPrompt byte for byte', T, async () => {
  const w = await new World().start();
  try {
    w.hub.ticket('wi_redo_dispatch', body);
    const r = await redo(w, 'wi_redo_dispatch');
    assert.equal(r.code, 200, r.body);
    assert.equal(r.json.state, 'scheduled');
    assert.match(r.json.task_id, /^task_/);
    assert.deepEqual(Object.keys(r.json), ['request_id', 'state', 'task_id']);
    const tk = await w.tasks.show(r.json.task_id);
    assert.equal(tk.spec.analysis_of, 'wi_redo_dispatch');
    const want = await analysisPrompt(w.face, await w.hub.client.getWorkItem('wi_redo_dispatch'));
    assert.equal(tk.spec.prompt, want);
    await waitFor('the runner saw it', () => w.runner.specOf(r.json.task_id) !== undefined);
    assert.ok(w.runner.specOf(r.json.task_id)!.prompt.includes(w.hub.content('wi_redo_dispatch')));
    assert.equal((await w.tasks.list()).length, 1);
  } finally {
    await w.dispose();
  }
});

test('AnalysisRedoWriteAndConfirmGate: the redo task writes through the narrow path; the wave is held until confirm', T, async () => {
  const w = await new World().start();
  try {
    w.hub.ticket('wi_redo_write', body);
    const r = await redo(w, 'wi_redo_write');
    assert.equal(r.json.state, 'scheduled', r.body);
    await writeAnalysisSection(w.face, r.json.task_id, 'wi_redo_write', '### 1. 改动范围\n\n#### 1.1 新稿\n\n- new draft\n');
    const written = w.hub.content('wi_redo_write');
    assert.ok(written.includes(autoAnalysisMarker(r.json.task_id)) && written.includes('- new draft') && written.includes('- old draft'), written);
    assert.ok(analysisUnconfirmed(written));
    // the wave's local guarantee: a snapshot carrying the stamp the redo replaced is held back
    assert.equal(w.face.redoBlocks('wi_redo_write', '2026-11-16T00:00:00Z'), true);
    const { content: confirmed, changed } = confirmAnalysisSection(written);
    assert.ok(changed);
    assert.ok(!confirmed.includes('pf:auto-analysis') && confirmed.includes('- new draft') && confirmed.includes('- old draft'));
    // a fresh snapshot (a newer updated_at): the ticket's own marker decides, the face holds nothing back
    assert.equal(w.face.redoBlocks('wi_redo_write', w.hub.tickets.get('wi_redo_write')!.updatedAt), false);
  } finally {
    await w.dispose();
  }
});

for (const status of ['running', 'paused', 'done', 'failed', 'canceled']) {
  test(`AnalysisRedoRefusesIneligibleUnchanged (${status})`, T, async () => {
    const w = await new World().start();
    try {
      w.hub.ticket('wi_redo_no', body, { status });
      const before = await snapshot(w, 'wi_redo_no');
      const r = await redo(w, 'wi_redo_no');
      assert.equal(r.code, 409, r.body);
      assert.ok(r.body.includes('in preparation (draft, needs_owner, ready) or parked'), r.body);
      assert.deepEqual(await snapshot(w, 'wi_redo_no'), before);
    } finally {
      await w.dispose();
    }
  });
}

test('AnalysisRedoRefusesIneligibleUnchanged (no bundle, no acceptance, local job, running analysis, pending request)', T, async () => {
  const w = await new World().start();
  try {
    const cases: Array<[string, () => Promise<void> | void, string]> = [
      ['wi_redo_nobundle', () => void (w.hub.tickets.get('wi_redo_nobundle')!.bundle = null), 'bundle'],
      [
        'wi_redo_nolist',
        () => {
          writeLane(w.wf, 'nolist', 'acceptance: none\nsteps:\n  - { id: build }\n');
          w.hub.tickets.get('wi_redo_nolist')!.bundle = 'nolist';
        },
        'does not require',
      ],
      ['wi_redo_pending', () => void w.jobs.add('wi_redo_pending'), 'execution job'],
      ['wi_redo_running', async () => void (await w.tasks.spawn({ project: 'proj', prompt: 'x', analysis_of: 'wi_redo_running' })), 'already has a running analysis task task_'],
      ['wi_redo_queued', async () => void (await w.face.queue.add({ work_item_id: 'wi_redo_queued', project: 'proj', enqueued_at: '', retries: 0 })), 'pending analysis request'],
    ];
    for (const [wi, setup, reason] of cases) {
      w.hub.ticket(wi, body);
      await setup();
      const before = await snapshot(w, wi);
      const r = await redo(w, wi);
      assert.notEqual(r.code, 200, `${wi}: ${r.body}`);
      assert.ok(r.body.includes(reason), `${wi}: ${r.body}`);
      assert.deepEqual(await snapshot(w, wi), before, wi);
    }
  } finally {
    await w.dispose();
  }
});

test('AnalysisRedoSurvivesRestart: the persisted round replays once — no second archive, no lost request', T, async () => {
  const root = mkdtempSync(join(tmpdir(), 'pf-e7-redo-'));
  const d = { dataDir: join(root, 'data'), ws: join(root, 'ws'), wf: join(root, 'wf') };
  mkdirSync(d.ws, { recursive: true });
  writeLane(d.wf, 'develop', 'steps:\n  - { id: build }\n');
  const hub = new Hub();
  hub.ticket('wi_redo_restart', body);
  try {
    const w1 = await new World({ ...d, hub }).start();
    await w1.fill(2);
    const r = await redo(w1, 'wi_redo_restart');
    assert.equal(r.json.state, 'queued', r.body);
    const before = hub.content('wi_redo_restart');
    await w1.dispose();
    const kept = readQueue(d.dataDir);
    assert.equal(kept.length, 1);
    assert.equal(kept[0]!.redo_request_id, r.json.request_id);
    const w2 = await new World({ ...d, hub }).start();
    try {
      await waitFor('the redo queue drained', async () => {
        await w2.face.dispatch();
        return readQueue(d.dataDir).length === 0;
      });
      assert.equal((await w2.tasksOf('wi_redo_restart')).length, 1);
      assert.equal(hub.content('wi_redo_restart'), before);
    } finally {
      await w2.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('AnalysisRedoConcurrentRequests: two simultaneous redos accept one; one archive, one request', T, async () => {
  const w = await new World().start();
  try {
    await w.fill(2);
    w.hub.ticket('wi_redo_race', body);
    const rs = await Promise.all([redo(w, 'wi_redo_race'), redo(w, 'wi_redo_race')]);
    const ok = rs.filter((r) => r.code === 200).length;
    const conflict = rs.filter((r) => r.code === 409 && /pending analysis request|being prepared/.test(r.body)).length;
    assert.equal(ok, 1, rs.map((r) => r.body).join('\n'));
    assert.equal(conflict, 1, rs.map((r) => r.body).join('\n'));
    assert.equal(w.hub.content('wi_redo_race').split('<!-- pf:analysis-archive ').length - 1, 2);
    assert.equal(w.queueEntries().length, 1);
  } finally {
    await w.dispose();
  }
});

test('AnalysisRedoStaleAutoWaveSkips: a snapshot fetched before the redo CAS is held back by redoBlocks', T, async () => {
  const w = await new World().start();
  try {
    const stale = '2026-11-22T00:00:00Z';
    w.hub.ticket('wi_redo_stale', body, { updatedAt: stale });
    assert.equal(w.face.redoBlocks('wi_redo_stale', stale), false, 'nothing holds the ticket before the redo');
    const r = await redo(w, 'wi_redo_stale');
    assert.equal(r.code, 200, r.body);
    assert.equal(w.face.redoBlocks('wi_redo_stale', stale), true);
    assert.equal(w.face.redoBlocks('wi_redo_stale', ''), true);
  } finally {
    await w.dispose();
  }
});

test('AnalysisRedoSlowHubKeepsAdmissionMoving: a redo waiting on its hub read holds no admission', T, async () => {
  const w = await new World().start();
  try {
    w.hub.ticket('wi_redo_slowhub', body);
    let unblock!: () => void;
    w.hub.gate.set('wi_redo_slowhub', new Promise<void>((r) => (unblock = r)));
    const pending = redo(w, 'wi_redo_slowhub');
    await waitFor('the redo reached the hub read', () => w.hub.readsOf('wi_redo_slowhub') > 0);
    const tk = await Promise.race([
      w.tasks.spawn({ project: 'proj', prompt: 'admission probe' }),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('an admission waited on the redo route')), 3_000)),
    ]);
    assert.match(tk.id, /^task_/);
    unblock();
    w.hub.gate.delete('wi_redo_slowhub');
    const r = await pending;
    assert.equal(r.code, 200, r.body);
  } finally {
    await w.dispose();
  }
});

test('PF233R1BlockedTicketRedo: a blocked, unclaimed ticket is eligible', T, async () => {
  const w = await new World().start();
  try {
    w.hub.ticket('wi_redo_blocked', body, { status: 'parked' });
    const r = await redo(w, 'wi_redo_blocked');
    assert.equal(r.code, 200, r.body);
    const content = w.hub.content('wi_redo_blocked');
    assert.ok(analysisRedoRequestID(content).found && content.includes('## 历次分析'), content);
  } finally {
    await w.dispose();
  }
});

test('PF233R1PersistFailureLeavesTicketUntouched: a queue persist failure refuses before the CAS', T, async () => {
  const w = await new World().start();
  try {
    w.hub.ticket('wi_redo_persist', body);
    const before = await snapshot(w, 'wi_redo_persist');
    mkdirSync(join(w.dataDir, 'analysis-queue.json'));
    const r = await redo(w, 'wi_redo_persist');
    assert.equal(r.code, 500, r.body);
    assert.ok(r.body.includes('persist the request before touching the ticket'), r.body);
    assert.equal(w.face.queue.entries().length, 0, 'no in-memory request');
    rmSync(join(w.dataDir, 'analysis-queue.json'), { recursive: true });
    assert.deepEqual(await snapshot(w, 'wi_redo_persist'), before);
  } finally {
    await w.dispose();
  }
});

test('PF233R1CASConflictRollsBack: a stale CAS refuses with the host reason, the request removed', T, async () => {
  const w = await new World().start();
  try {
    w.hub.ticket('wi_redo_cas', body);
    const before = await snapshot(w, 'wi_redo_cas');
    w.hub.conflictAlways.add('wi_redo_cas');
    const r = await redo(w, 'wi_redo_cas');
    assert.equal(r.code, 409, r.body);
    assert.ok(r.body.includes('changed since it was read'), r.body);
    assert.deepEqual(await snapshot(w, 'wi_redo_cas'), before);
  } finally {
    await w.dispose();
  }
});

test('PF233R1LeftoverRequestDropped: a persisted round whose ticket never got the marker is dropped, nothing spawned', T, async () => {
  const w = await new World().start();
  try {
    w.hub.ticket('wi_redo_leftover', body);
    const before = await snapshot(w, 'wi_redo_leftover');
    await w.face.queue.add({ work_item_id: 'wi_redo_leftover', project: 'proj', enqueued_at: '', retries: 0, redo_request_id: 'redo_cccccccccccccccc' });
    await w.face.dispatchNow();
    assert.deepEqual(w.queueIDs(), []);
    assert.deepEqual(await snapshot(w, 'wi_redo_leftover'), { ...before, queue: 0 });
  } finally {
    await w.dispose();
  }
});
