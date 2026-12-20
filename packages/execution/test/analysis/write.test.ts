// write.test.ts — the narrow write path POST /task/analysis-write and its token gates:
// a step token is refused 403, a task token never writes another ticket. Every request goes through the station's
// router and its guard (E0), as the socket face hands it over.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { autoAnalysisMarker } from '../../../contract/index.ts';
import { newAnalysisRoundID } from '../../src/analysis/index.ts';
import { T, World, waitFor } from './fixtures.ts';

const reviewBody = '## 背景\n\nthe body before the write\n\n## Acceptance\n\n- AC1 x — carried by build\n';

async function reviewTask(w: World, wi: string): Promise<string> {
  w.hub.ticket(wi, reviewBody);
  await w.face.rounds.register(wi, newAnalysisRoundID());
  const tk = await w.tasks.spawn({ project: 'proj', prompt: 'review', analysis_of: wi, analysis_mode: 'plan_review', analysis_round: 1 });
  await waitFor('the review task running', () => w.runner.calls.includes(tk.id));
  return tk.id;
}

function patchCount(w: World, wi: string): number {
  return w.hub.calls.filter((c) => c.method === 'PATCH' && c.path === '/api/v1/work-items/' + wi).length;
}

test('the draft lands in `## 分析` with the marker; every other section is untouched', T, async () => {
  const w = await new World().start();
  try {
    const id = await w.analysisTask('wi_w72_write');
    const r = await w.probeWrite(id, '### 1. 改动范围\n\n- internal/x\n');
    assert.equal(r.code, 200, r.body);
    assert.equal(r.body, '{"state":"written"}\n');
    const after = w.hub.content('wi_w72_write');
    assert.ok(after.includes(autoAnalysisMarker(id)), after);
    assert.ok(after.includes('### 1. 改动范围'), after);
    assert.ok(after.includes('the body before the write') && after.includes('## Acceptance\n\n- AC1 x — carried by build\n'), after);
  } finally {
    await w.dispose();
  }
});

test('a hand-written analysis section refuses replacement and leaves the ticket unchanged', T, async () => {
  const w = await new World().start();
  try {
    const id = await w.analysisTask('wi_w72_taken');
    w.hub.tickets.get('wi_w72_taken')!.content = '## 背景\n\nx\n\n## 分析\n\n免分析（2026-11-16，owner）\n\n## Acceptance\n\n- AC1 x — carried by build\n';
    const before = w.hub.content('wi_w72_taken');
    const r = await w.probeWrite(id, '### 1. 改动范围\n\n- mine now\n');
    assert.equal(r.code, 409, r.body);
    assert.match(r.body, /DAEMON-409.*already written by someone else/);
    assert.equal(w.hub.content('wi_w72_taken'), before);
  } finally {
    await w.dispose();
  }
});

test('a stale analysis CAS re-reads the ticket and preserves owner edits elsewhere', T, async () => {
  const w = await new World().start();
  try {
    const id = await w.analysisTask('wi_w72_cas');
    w.hub.staleOnce = 'wi_w72_cas';
    const r = await w.probeWrite(id, '### 1. 改动范围\n\n- draft\n');
    assert.equal(r.code, 200, r.body);
    const after = w.hub.content('wi_w72_cas');
    assert.ok(after.includes('owner edited while the task ran'), after);
    assert.ok(after.includes(autoAnalysisMarker(id)) && after.includes('### 1. 改动范围'), after);
  } finally {
    await w.dispose();
  }
});

for (const mode of ['analysis', 'plan_review']) {
  const draft = mode === 'analysis' ? '### 1. 改动范围\n\n- race\n' : '结论：通过\n\n- ok\n';

  test(`three stale PATCH refusals stop the write after three attempts (${mode})`, T, async () => {
    const w = await new World().start();
    try {
      const wi = `wi_write_conflict_${mode}`;
      const task = mode === 'analysis' ? await w.analysisTask(wi) : await reviewTask(w, wi);
      w.hub.conflictAlways.add(wi);
      const before = { content: w.hub.content(wi), updated: w.hub.tickets.get(wi)!.updatedAt };
      const r = await w.probeWrite(task, draft);
      assert.equal(r.code, 409, r.body);
      assert.ok(r.body.includes('changed since it was read'), r.body);
      assert.equal(patchCount(w, wi), 3);
      assert.deepEqual({ content: w.hub.content(wi), updated: w.hub.tickets.get(wi)!.updatedAt }, before);
      assert.equal(w.face.rounds.has(wi), true, 'a stale CAS keeps the round for the next draft');
    } finally {
      await w.dispose();
    }
  });

  test(`a lost round makes one PATCH, forgets the round and refuses the next write without one (${mode})`, T, async () => {
    const w = await new World().start();
    try {
      const wi = `wi_write_lost_${mode}`;
      const task = mode === 'analysis' ? await w.analysisTask(wi) : await reviewTask(w, wi);
      w.hub.rounds.delete(wi);
      const before = { content: w.hub.content(wi), updated: w.hub.tickets.get(wi)!.updatedAt };
      const r = await w.probeWrite(task, draft);
      assert.equal(r.code, 409, r.body);
      assert.ok(r.body.includes('no longer current'), r.body);
      assert.equal(patchCount(w, wi), 1, 'one fenced attempt, no CAS retry');
      assert.equal(w.face.rounds.has(wi), false, 'the lost round is forgotten');
      assert.deepEqual({ content: w.hub.content(wi), updated: w.hub.tickets.get(wi)!.updatedAt }, before);
      const again = await w.probeWrite(task, draft);
      assert.equal(again.code, 409, again.body);
      assert.equal(patchCount(w, wi), 1, 'no PATCH after the round was forgotten');
    } finally {
      await w.dispose();
    }
  });
}

test('a hand-written analysis appearing on the stale re-read is still refused', T, async () => {
  const w = await new World().start();
  try {
    const id = await w.analysisTask('wi_write_manual_race');
    const manual = '## 背景\n\nx\n\n## 分析\n\n人手分析\n\n## Acceptance\n\n- AC1 x — carried by build\n';
    w.hub.staleOnce = 'wi_write_manual_race';
    w.hub.staleEdits.set('wi_write_manual_race', (t) => void (t.content = manual));
    const r = await w.probeWrite(id, '### 1. 改动范围\n\n- race\n');
    assert.equal(r.code, 409, r.body);
    assert.match(r.body, /already written by someone else/);
    assert.equal(patchCount(w, 'wi_write_manual_race'), 1, 'the refusal stops before another PATCH');
    assert.equal(w.hub.content('wi_write_manual_race'), manual);
  } finally {
    await w.dispose();
  }
});

test('an ordinary task cannot write analysis and receives DAEMON-403', T, async () => {
  const w = await new World().start();
  try {
    w.hub.ticket('wi_w72_other', '## 背景\n\nx\n');
    const tk = await w.tasks.spawn({ project: 'proj', prompt: 'ordinary' });
    const before = w.hub.content('wi_w72_other');
    const r = await w.req('POST', '/task/analysis-write', JSON.stringify({ content: '### 1. 改动范围\n\n- hijack\n' }), w.taskIdentity(tk.id, 'wi_w72_other'));
    assert.equal(r.code, 403, r.body);
    assert.ok(r.body.includes('DAEMON-403') && r.body.includes(`task ${tk.id} is not a running analysis task of this daemon`), r.body);
    assert.equal(w.hub.content('wi_w72_other'), before);
  } finally {
    await w.dispose();
  }
});

test('a draft that opens a top-level section is refused with DAEMON-400 and leaves the ticket unchanged', T, async () => {
  const w = await new World().start();
  try {
    const id = await w.analysisTask('wi_w72_shape');
    const before = w.hub.content('wi_w72_shape');
    for (const draft of ['### 2. 证明命令\n\n```\n# 在仓库根运行\nmake test\n```\n', '## 1. 改动范围\n\n- x\n']) {
      const r = await w.probeWrite(id, draft);
      assert.equal(r.code, 400, r.body);
      assert.ok(r.body.includes('DAEMON-400'), r.body);
      assert.equal(w.hub.content('wi_w72_shape'), before);
    }
    const ok = await w.probeWrite(id, '### 2. 证明命令\n\n```\nmake test   # 在仓库根运行\n```\n');
    assert.equal(ok.code, 200, ok.body);
  } finally {
    await w.dispose();
  }
});

test('a step token writing an analysis is refused 403 by the guard (step wording), nothing written', T, async () => {
  const w = await new World().start();
  try {
    const id = await w.analysisTask('wi_g6_step');
    void id;
    const before = w.hub.content('wi_g6_step');
    const r = await w.req('POST', '/task/analysis-write', JSON.stringify({ content: '### 1. x\n' }), w.stepIdentity('wi_g6_step'));
    assert.equal(r.code, 403, r.body);
    assert.ok(r.body.includes('belongs to the step process tree of work item wi_g6_step'), r.body);
    assert.equal(w.hub.content('wi_g6_step'), before);
    const user = await w.req('POST', '/task/analysis-write', JSON.stringify({ content: '### 1. x\n' }));
    assert.equal(user.code, 403, user.body);
    assert.ok(user.body.includes('serves task agents only'), user.body);
    assert.equal(w.hub.content('wi_g6_step'), before);
  } finally {
    await w.dispose();
  }
});

test("a task token never writes another ticket — the ticket is its task's, a foreign claims.wi or a finished task is refused", T, async () => {
  const w = await new World().start();
  try {
    const a = await w.analysisTask('wi_g6_a');
    w.hub.ticket('wi_g6_b', '## 背景\n\nb\n\n## Acceptance\n\n- AC1 — carried by build\n');
    const beforeB = w.hub.content('wi_g6_b');
    // the request names no ticket: a body field naming another one is no way in
    const r1 = await w.req('POST', '/task/analysis-write', JSON.stringify({ content: '### 1. a\n', work_item_id: 'wi_g6_b' }), w.taskIdentity(a, 'wi_g6_a'));
    assert.equal(r1.code, 200, r1.body);
    assert.equal(w.hub.content('wi_g6_b'), beforeB);
    assert.ok(w.hub.content('wi_g6_a').includes(autoAnalysisMarker(a)));
    // a token whose claims name another work item than the task's record
    const r2 = await w.req('POST', '/task/analysis-write', JSON.stringify({ content: '### 1. b\n' }), w.taskIdentity(a, 'wi_g6_b'));
    assert.equal(r2.code, 403, r2.body);
    assert.equal(w.hub.content('wi_g6_b'), beforeB);
    // a task token is refused every other write by the guard (task wording)
    const r3 = await w.req('POST', '/analysis/enqueue', JSON.stringify({ work_item_id: 'wi_g6_b', project: 'proj' }), w.taskIdentity(a, 'wi_g6_a'));
    assert.equal(r3.code, 403, r3.body);
    assert.ok(r3.body.includes(`belongs to the task process tree of ${a}`), r3.body);
    // once the task ended, its token writes nothing
    w.runner.release();
    await waitFor('the task ended', async () => (await w.tasks.show(a)).state !== 'running');
    const before = w.hub.content('wi_g6_a');
    const r4 = await w.probeWrite(a, '### 1. late\n');
    assert.equal(r4.code, 403, r4.body);
    assert.equal(w.hub.content('wi_g6_a'), before);
  } finally {
    await w.dispose();
  }
});
