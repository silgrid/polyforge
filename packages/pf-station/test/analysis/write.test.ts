// write.test.ts — the narrow write path POST /task/analysis-write and its token gates (polyforge#286 dev.29 E7). Go:
// internal/polyforge/daemon/w72_analysis_write_test.go, w72_analysis_draft_shape_test.go; gate G6 (TS-SPLIT §4): a
// step token is refused 403, a task token never writes another ticket. Every request goes through the station's
// router and its guard (E0), as the socket face hands it over.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { autoAnalysisMarker } from '@polyforge/pf-core/workflow';
import { T, World, waitFor } from './fixtures.ts';

test('W72AnalysisWriteReplacesOnlySection: the draft lands in `## 分析` with the marker; every other section is untouched', T, async () => {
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

test('W72AnalysisWriteRefusedWhenSectionTaken: a hand-written section refuses the write, the ticket unchanged', T, async () => {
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

test('W72AnalysisWriteCASRetryKeepsOwnerEdits: a stale CAS re-reads and keeps the owner edit elsewhere', T, async () => {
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

test('W72NonAnalysisTaskCannotWrite: an ordinary task is refused DAEMON-403, nothing written', T, async () => {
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

test('W72AnalysisWriteRefusesSectionEndingLine: a line opening "# " or "## " is DAEMON-400, the ticket unchanged', T, async () => {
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

test('G6: a step token writing an analysis is refused 403 by the guard (step wording), nothing written', T, async () => {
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

test("G6: a task token never writes another ticket — the ticket is its task's, a foreign claims.wi or a finished task is refused", T, async () => {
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
