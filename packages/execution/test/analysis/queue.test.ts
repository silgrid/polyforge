// queue.test.ts — the pending-analysis queue and its scheduler (polyforge#286 dev.29 E7). Go:
// internal/polyforge/daemon/w72_analysis_queue_test.go, w72_analysis_queue_order_test.go,
// w72_analysis_dispatch_reads_test.go, w72_analysis_failure_comment_test.go, w115_requeued_draft_analysis_test.go.
// POST /task/spawn is cut (D10): the fillers that hold the task bound are spawned on the manager directly.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { replaceAnalysisSection } from '../../src/index.ts';
import { autoAnalysisMarker, confirmAnalysisSection, hasAnalysis, analysisUnconfirmed } from '../../../contract/index.ts';
import { GateRunner, Hub, T, World, readQueue, sleep, waitFor, writeLane } from './fixtures.ts';
import { ErrorTransientCapped, StateCapped, type Task } from '../../../session/src/task/index.ts';
import { onAnalysisTaskTerminal } from '../../src/analysis/analysis_queue.ts';

test('W72AnalysisEnqueueSpawnsImmediately: a free slot schedules one analysis task bound to the ticket', T, async () => {
  const w = await new World().start();
  try {
    w.hub.ticket('wi_w72_a', '## 背景\n\nthe ticket body\n\n## Acceptance\n\n- AC1 x — carried by build\n',
      { slug: 'proj#42', goal: '修复登录\n超时' });
    const res = await w.enqueue('wi_w72_a');
    assert.equal(res.state, 'scheduled');
    assert.match(res.task_id!, /^task_/);
    assert.equal((await w.tasks.show(res.task_id!)).spec.analysis_of, 'wi_w72_a');
    assert.equal((await w.tasks.show(res.task_id!)).spec.title, '分析 proj#42：修复登录 超时');
    const listed = (await w.req('GET', '/task/list')).json.tasks.find((task: Task) => task.id === res.task_id);
    assert.equal(listed.spec.title, '分析 proj#42：修复登录 超时');
    assert.equal(listed.spec.prompt, undefined);
    await waitFor('the runner saw the task', () => w.runner.specOf(res.task_id!) !== undefined);
    const spec = w.runner.specOf(res.task_id!)!;
    assert.ok(spec.prompt.includes('the ticket body') && spec.prompt.includes('提交前分析'), spec.prompt);
    assert.deepEqual(w.queueIDs(), [], 'a scheduled analysis leaves nothing queued');
    assert.equal((await w.tasks.list()).length, 1, 'one enqueue, one task');
  } finally {
    await w.dispose();
  }
});

test('W72AnalysisQueuedWhenSlotsFull: a full lane queues in order; a freed slot dispatches both in order', T, async () => {
  const w = await new World().start();
  try {
    await w.fill(2);
    w.hub.ticket('wi_w72_a', '## 背景\n\nbody a\n');
    w.hub.ticket('wi_w72_b', '## 背景\n\nbody b\n');
    assert.equal((await w.enqueue('wi_w72_a')).state, 'queued');
    assert.equal((await w.enqueue('wi_w72_b')).state, 'queued');
    assert.deepEqual(w.queueIDs(), ['wi_w72_a', 'wi_w72_b']);
    w.runner.release();
    await waitFor('both analyses dispatched', () => w.runner.calls.length >= 4);
    assert.equal((await w.tasks.show(w.runner.calls[2]!)).spec.analysis_of, 'wi_w72_a');
    assert.equal((await w.tasks.show(w.runner.calls[3]!)).spec.analysis_of, 'wi_w72_b');
    await waitFor('the queue empties', () => w.queueIDs().length === 0);
  } finally {
    await w.dispose();
  }
});

test('W72AnalysisQueueSurvivesRestart: a queued request replays on the restarted face', T, async () => {
  const root = mkdtempSync(join(tmpdir(), 'pf-e7-restart-'));
  const dirs = { dataDir: join(root, 'data'), ws: join(root, 'ws'), wf: join(root, 'wf') };
  mkdirSync(dirs.ws, { recursive: true });
  writeLane(dirs.wf, 'develop', 'steps:\n  - { id: build }\n');
  const hub = new Hub();
  hub.ticket('wi_w72_r', '## 背景\n\nsurvives\n');
  try {
    const w1 = await new World({ ...dirs, hub }).start();
    await w1.fill(2);
    assert.equal((await w1.enqueue('wi_w72_r')).state, 'queued');
    await w1.close();
    await w1.dispose();
    const w2 = await new World({ ...dirs, hub }).start();
    try {
      await w2.face.dispatch();
      await waitFor('the queued analysis dispatched', () => w2.runner.calls.length > 0);
      assert.equal((await w2.tasks.show(w2.runner.calls[0]!)).spec.analysis_of, 'wi_w72_r');
    } finally {
      await w2.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('W72AnalysisQueueDropsTerminalAndAnalyzed: analyzed and terminal tickets are never scheduled', T, async () => {
  const w = await new World().start();
  try {
    w.hub.ticket('wi_w72_done', '## 分析\n\n免分析（2026-11-16，owner）\n');
    assert.equal((await w.enqueue('wi_w72_done')).state, 'not_needed');
    w.hub.ticket('wi_w72_gone', '## 背景\n\nx\n', { status: 'done' });
    assert.equal((await w.enqueue('wi_w72_gone')).state, 'not_needed');
    await w.fill(2);
    w.hub.ticket('wi_w72_late', '## 背景\n\nx\n');
    assert.equal((await w.enqueue('wi_w72_late')).state, 'queued');
    w.hub.tickets.get('wi_w72_late')!.status = 'canceled';
    await waitFor('the entry left the queue', async () => {
      await w.face.dispatch();
      return w.queueIDs().length === 0;
    });
    assert.equal((await w.tasksOf('wi_w72_late')).length, 0, "a terminal ticket's analysis never spawns");
  } finally {
    await w.dispose();
  }
});

test('W72AnalysisQueuedWhileExecDisabled: a closed plane queues without dispatching; reopened, the tick dispatches', T, async () => {
  const w = await new World({ execDisabled: 'the test disabled it' }).start();
  try {
    w.hub.ticket('wi_w72_off', '## 背景\n\nx\n');
    assert.equal((await w.enqueue('wi_w72_off')).state, 'queued');
    for (let i = 0; i < 10; i++) {
      await w.face.dispatch();
      await sleep(10);
    }
    assert.equal(w.runner.calls.length, 0);
    w.execDisabled = '';
    await waitFor('dispatched after the plane reopened', async () => {
      await w.face.dispatch();
      return w.runner.calls.length > 0;
    });
    assert.equal((await w.tasks.show(w.runner.calls[0]!)).spec.analysis_of, 'wi_w72_off');
  } finally {
    await w.dispose();
  }
});

for (const tc of [
  { name: 'slots full', fill: true, execDisabled: '' },
  { name: 'execution disabled', fill: false, execDisabled: 'the test disabled it' },
]) {
  test(`W72BlockedQueueDoesNotReadHubEveryTick (${tc.name}): at most one cleanup read per DrainInterval`, T, async () => {
    const w = await new World({ drainIntervalMs: 3_600_000, execDisabled: tc.execDisabled }).start();
    try {
      if (tc.fill) await w.fill(2);
      w.hub.ticket('wi_w72_wait', '## 背景\n\nx\n');
      assert.equal((await w.enqueue('wi_w72_wait')).state, 'queued');
      const base = w.hub.readsOf('wi_w72_wait');
      for (let i = 0; i < 30; i++) {
        await w.face.dispatch();
        await sleep(10);
      }
      assert.ok(w.hub.readsOf('wi_w72_wait') - base <= 1, `~30 walks read the queued ticket ${w.hub.readsOf('wi_w72_wait') - base} times`);
    } finally {
      await w.dispose();
    }
  });
}

test("W72CancelledAnalysisIsNotRequeued: an owner's cancel comments, never re-queues", T, async () => {
  const w = await new World().start();
  try {
    const id = await w.analysisTask('wi_w72_cancel');
    const r = await w.req('POST', '/task/cancel/' + id);
    assert.equal(r.code, 200, r.body);
    await waitFor('the comment', () => w.hub.commentsOf('wi_w72_cancel').length > 0);
    const c = w.hub.commentsOf('wi_w72_cancel')[0]!;
    assert.ok(c.includes(id) && c.includes('取消'), c);
    assert.ok(!c.includes('重新入队'), c);
    assert.deepEqual(w.queueIDs(), []);
  } finally {
    await w.dispose();
  }
});

test('W72UnreadableQueueHeadIsDropped: a CORE-404 head is dropped, the entry behind it dispatches', T, async () => {
  const w = await new World().start();
  try {
    await w.fill(2);
    w.hub.ticket('wi_w72_lost', '## 背景\n\nx\n');
    w.hub.ticket('wi_w72_next', '## 背景\n\ny\n');
    assert.equal((await w.enqueue('wi_w72_lost')).state, 'queued');
    assert.equal((await w.enqueue('wi_w72_next')).state, 'queued');
    w.hub.fail.set('wi_w72_lost', { status: 404, code: 'CORE-404', detail: 'work item not found' });
    w.runner.release();
    await waitFor('the entry behind the unreadable head dispatches', async () => {
      await w.face.dispatch();
      return (await w.tasksOf('wi_w72_next')).length > 0;
    });
    await waitFor('the queue empties', () => w.queueIDs().length === 0);
    assert.equal((await w.tasksOf('wi_w72_lost')).length, 0);
    assert.ok(w.logs.some((l) => l.includes('wi_w72_lost cannot be read')), w.logs.join('\n'));
  } finally {
    await w.dispose();
  }
});

test('W72EnqueueKeepsQueueOrder: a new request never overtakes a waiting entry', T, async () => {
  const w = await new World().start();
  try {
    await w.fill(2);
    w.hub.ticket('wi_w72_first', '## 背景\n\nx\n');
    w.hub.ticket('wi_w72_second', '## 背景\n\ny\n');
    assert.equal((await w.enqueue('wi_w72_first')).state, 'queued');
    w.hub.fail.set('wi_w72_first', { transport: 'aihub: connection refused' });
    w.runner.release();
    await waitFor('the fillers end', async () => (await w.tasks.list()).every((t) => t.state !== 'running'));
    assert.equal((await w.enqueue('wi_w72_second')).state, 'queued', 'a free slot, a waiting entry: the new request queues behind it');
    assert.deepEqual(w.queueIDs(), ['wi_w72_first', 'wi_w72_second']);
    w.hub.fail.delete('wi_w72_first');
    await waitFor('both dispatch', async () => {
      await w.face.dispatch();
      return (await w.tasksOf('wi_w72_first')).length + (await w.tasksOf('wi_w72_second')).length === 2;
    });
    const order = (await w.tasks.list()).reverse().filter((t) => t.spec.analysis_of).map((t) => t.spec.analysis_of);
    assert.deepEqual(order, ['wi_w72_first', 'wi_w72_second']);
  } finally {
    await w.dispose();
  }
});

test('W72FailedAnalysisLeavesComment: one comment naming the task, 失败 and the draft count; the draft stays', T, async () => {
  const w = await new World().start();
  try {
    const id = await w.analysisTask('wi_w72_fail');
    const wr = await w.probeWrite(id, '### 1. 改动范围\n\n- a\n\n### 2. 证明命令\n\n- b\n');
    assert.equal(wr.code, 200, wr.body);
    w.runner.fail = true;
    w.runner.release();
    await waitFor('the comment', () => w.hub.commentsOf('wi_w72_fail').length > 0);
    const c = w.hub.commentsOf('wi_w72_fail')[0]!;
    for (const want of [id, '失败', '第 2 项']) assert.ok(c.includes(want), `${want}: ${c}`);
    assert.ok(w.hub.content('wi_w72_fail').includes('### 2. 证明命令'));
  } finally {
    await w.dispose();
  }
});

test('W72CappedAnalysisLeavesComment', T, async () => {
  const w = await new World().start();
  try {
    const id = await w.analysisTask('wi_w72_cap');
    w.runner.capped = true;
    w.runner.release();
    await waitFor('the comment', () => w.hub.commentsOf('wi_w72_cap').length > 0);
    const c = w.hub.commentsOf('wi_w72_cap')[0]!;
    for (const want of [id, '截停', '第 0 项']) assert.ok(c.includes(want), `${want}: ${c}`);
  } finally {
    await w.dispose();
  }
});

test('W72CompletedAnalysisCommentsNothing', T, async () => {
  const w = await new World().start();
  try {
    const id = await w.analysisTask('wi_w72_ok');
    w.runner.release();
    await waitFor('the task completed', async () => (await w.tasks.show(id)).state === 'completed');
    await sleep(100);
    assert.deepEqual(w.hub.commentsOf('wi_w72_ok'), []);
  } finally {
    await w.dispose();
  }
});

/** A restart round over shared directories (Go w72RestartWorld). */
function restartDirs(): { root: string; dataDir: string; ws: string; wf: string } {
  const root = mkdtempSync(join(tmpdir(), 'pf-e7-rounds-'));
  const d = { root, dataDir: join(root, 'data'), ws: join(root, 'ws'), wf: join(root, 'wf') };
  mkdirSync(d.ws, { recursive: true });
  writeLane(d.wf, 'develop', 'steps:\n  - { id: build }\n');
  return d;
}

test('W72InterruptedAnalysisRequeuedOnRestart: twice re-queued with its retry count, the third interrupt names the cap', T, async () => {
  const d = restartDirs();
  const hub = new Hub();
  hub.ticket('wi_w72_r', '## 背景\n\nx\n\n## Acceptance\n\n- AC1 — carried by build\n');
  try {
    const w1 = await new World({ ...d, hub }).start();
    const res = await w1.enqueue('wi_w72_r');
    assert.equal(res.state, 'scheduled');
    await waitFor('running', () => w1.runner.calls.length > 0);
    const first = w1.runner.calls[0]!;
    await w1.dispose();
    const c1 = hub.commentsOf('wi_w72_r').at(-1)!;
    for (const want of [first, '中断', '第 1/2 次']) assert.ok(c1.includes(want), `${want}: ${c1}`);

    const w2 = await new World({ ...d, hub, runner: new GateRunner() }).start();
    await w2.face.dispatch();
    await waitFor('the re-queued analysis running', () => w2.runner.calls.length > 0);
    const second = w2.runner.calls[0]!;
    const tk = await w2.tasks.show(second);
    assert.equal(tk.spec.analysis_of, 'wi_w72_r');
    assert.equal(tk.spec.analysis_retries, 1);
    await w2.dispose();
    const c2 = hub.commentsOf('wi_w72_r').at(-1)!;
    for (const want of [second, '中断', '第 2/2 次']) assert.ok(c2.includes(want), `${want}: ${c2}`);

    const w3 = await new World({ ...d, hub }).start();
    await w3.face.dispatch();
    await waitFor('the second re-queue running', () => w3.runner.calls.length > 0);
    await w3.dispose();
    assert.ok(hub.commentsOf('wi_w72_r').at(-1)!.includes('上限'), hub.commentsOf('wi_w72_r').at(-1));
    assert.deepEqual(readQueue(d.dataDir), [], 'the capped analysis is not re-queued');
  } finally {
    rmSync(d.root, { recursive: true, force: true });
  }
});

test('W115InterruptedDraftAnalysisResumesOnRestart: the re-queued entry dispatches past its own unconfirmed draft', T, async () => {
  const d = restartDirs();
  const hub = new Hub();
  hub.ticket('wi_w115_r', '## 背景\n\nx\n\n## Acceptance\n\n- AC1 — carried by build\n');
  try {
    const w1 = await new World({ ...d, hub }).start();
    assert.equal((await w1.enqueue('wi_w115_r')).state, 'scheduled');
    await waitFor('running', () => w1.runner.calls.length > 0);
    const first = w1.runner.calls[0]!;
    const draft = '### 1. 改动范围\n\n- internal/polyforge/daemon/analysis_queue.go 的重新派发判定\n';
    const wr = await w1.probeWrite(first, draft);
    assert.equal(wr.code, 200, wr.body);
    assert.ok(hub.content('wi_w115_r').includes(autoAnalysisMarker(first)));
    await w1.dispose();
    const c = hub.commentsOf('wi_w115_r')[0]!;
    for (const want of [first, '被中断', '第 1 项', '已重新入队，接着已写的部分继续', '第 1/2 次']) assert.ok(c.includes(want), `${want}: ${c}`);

    const w2 = await new World({ ...d, hub }).start();
    try {
      await w2.face.dispatch();
      await waitFor('the re-queued analysis running', () => w2.runner.calls.length > 0);
      const second = w2.runner.calls[0]!;
      const tk = await w2.tasks.show(second);
      assert.equal(tk.spec.analysis_of, 'wi_w115_r');
      assert.equal(tk.spec.analysis_retries, 1);
      assert.ok(w2.runner.specOf(second)!.prompt.includes(draft));
      await waitFor('the dispatched entry left the queue', () => w2.queueIDs().length === 0);
    } finally {
      await w2.dispose();
    }
  } finally {
    rmSync(d.root, { recursive: true, force: true });
  }
});

test('W115RequeueDropsMarkerlessAnalysis: a confirmed or hand-written section drops the re-queued entry', T, async () => {
  const d = restartDirs();
  const hub = new Hub();
  hub.ticket('wi_w115_conf', '## 背景\n\nx\n\n## Acceptance\n\n- AC1 — carried by build\n');
  hub.ticket('wi_w115_hand', '## 背景\n\nx\n\n## Acceptance\n\n- AC1 — carried by build\n');
  try {
    const w1 = await new World({ ...d, hub }).start();
    hub.ticket('wi_w115_first', '## 背景\n\nx\n\n## 分析\n\n' + autoAnalysisMarker('task_w115_pre') + '\n\n### 1. 改动范围\n\n- a\n\n## Acceptance\n\n- AC1 — carried by build\n');
    assert.equal((await w1.enqueue('wi_w115_first')).state, 'not_needed', 'a draft needs no FIRST analysis');
    const conf = await w1.enqueue('wi_w115_conf');
    const hand = await w1.enqueue('wi_w115_hand');
    assert.equal(conf.state, 'scheduled');
    assert.equal(hand.state, 'scheduled');
    await waitFor('both running', () => w1.runner.calls.length >= 2);
    assert.equal((await w1.probeWrite(conf.task_id!, '### 1. 改动范围\n\n- conf\n')).code, 200);
    assert.equal((await w1.probeWrite(hand.task_id!, '### 1. 改动范围\n\n- hand\n')).code, 200);
    await w1.dispose();
    assert.deepEqual(new Set(readQueue(d.dataDir).map((e) => e.work_item_id)), new Set(['wi_w115_conf', 'wi_w115_hand']));
    const ct = hub.tickets.get('wi_w115_conf')!;
    const { content: confirmed, changed } = confirmAnalysisSection(ct.content!);
    assert.ok(changed);
    ct.content = confirmed;
    const ht = hub.tickets.get('wi_w115_hand')!;
    ht.content = replaceAnalysisSection(ht.content!, '手写分析（owner，2026-11-18）：改 internal/polyforge/daemon/analysis_queue.go 的重新派发判定即可。').doc;
    for (const wi of ['wi_w115_conf', 'wi_w115_hand']) assert.ok(hasAnalysis(hub.content(wi)) && !analysisUnconfirmed(hub.content(wi)));
    const w2 = await new World({ ...d, hub }).start();
    try {
      await waitFor('both entries dropped', async () => {
        await w2.face.dispatch();
        return w2.queueIDs().length === 0;
      });
      assert.deepEqual(w2.runner.calls, []);
    } finally {
      await w2.dispose();
    }
  } finally {
    rmSync(d.root, { recursive: true, force: true });
  }
});

test('W72AnalysisPromptReReadsTicket: the next candidate is prompted with its predecessor\'s draft', T, async () => {
  const w = await new World({ candidates: ['pi:w72/first', 'pi:w72/second'] }).start();
  try {
    const { StuckError } = await import('../../../session/src/task/index.ts');
    let proceed!: () => void;
    const gate = new Promise<void>((r) => (proceed = r));
    w.runner.custom = async (signal, _spec, n) => {
      if (n > 1) return { result: { report: 'continued draft', tokens: 1, tokenCapped: false }, err: null };
      await Promise.race([gate, new Promise((r) => signal.addEventListener('abort', r, { once: true }))]);
      return { result: { report: '', tokens: 1, tokenCapped: false }, err: new StuckError('model_hung', 'no model output for 7m0s') };
    };
    w.hub.ticket('wi_w72_reread', '## 背景\n\nthe idea\n\n## Acceptance\n\n- AC1 x — carried by build\n');
    const res = await w.enqueue('wi_w72_reread');
    assert.equal(res.state, 'scheduled');
    await waitFor('the first candidate started', () => w.runner.specs.length > 0);
    assert.equal((await w.probeWrite(res.task_id!, '### 1. 改动范围\n\n- written by the first candidate\n')).code, 200);
    proceed();
    await waitFor('the second candidate ran', () => w.runner.specs.length >= 2);
    assert.ok(!w.runner.specs[0]!.prompt.includes('written by the first candidate'));
    assert.ok(w.runner.specs[1]!.prompt.includes('written by the first candidate'));
    assert.ok(w.runner.specs[1]!.prompt.includes('the idea'));
    await waitFor('completed', async () => (await w.tasks.show(res.task_id!)).state === 'completed');
    const shown = await w.req('GET', '/task/show/' + res.task_id);
    assert.equal(shown.code, 200);
    assert.deepEqual(shown.json.attempts, [{ candidate: 'pi:w72/first', cause: 'model_hung', evidence: 'no model output for 7m0s' }]);
  } finally {
    await w.dispose();
  }
});

test('the queue file keeps Go\'s shape (version 1, indented entries) and a corrupt copy is set aside', T, async () => {
  const { readFileSync, writeFileSync, existsSync } = await import('node:fs');
  const w = await new World().start();
  try {
    await w.fill(2);
    w.hub.ticket('wi_shape', '## 背景\n\nx\n');
    assert.equal((await w.enqueue('wi_shape')).state, 'queued');
    const raw = readFileSync(join(w.dataDir, 'analysis-queue.json'), 'utf8');
    assert.match(raw, /^\{\n  "version": 1,\n  "entries": \[\n    \{\n      "work_item_id": "wi_shape",\n      "project": "proj",\n      "enqueued_at": "[^"]+",\n      "retries": 0\n    \}\n  \]\n\}$/);
  } finally {
    await w.dispose();
  }
  const root = mkdtempSync(join(tmpdir(), 'pf-e7-corrupt-'));
  try {
    mkdirSync(join(root, 'data'));
    writeFileSync(join(root, 'data', 'analysis-queue.json'), '{not json');
    const w2 = await new World({ dataDir: join(root, 'data') }).start();
    assert.ok(existsSync(join(root, 'data', 'analysis-queue.json.corrupt')));
    assert.ok(w2.logs.some((l) => l.includes('unparsable (set aside as .corrupt)')), w2.logs.join('\n'));
    await w2.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a shutdown that interrupts a spawn the walk is still waiting for keeps its re-queue (the walk drops by identity)', T, async () => {
  // the stand-in manager's seam holds the spawn's answer back until the interrupted task's hooks ran
  const w = await new World({ manager: 'fake' }).start();
  try {
    await w.fill(2);
    w.hub.ticket('wi_race', '## 背景\n\nx\n');
    assert.equal((await w.enqueue('wi_race')).state, 'queued');
    // the walk's spawn is recorded and running when the station stops; its answer reaches the walk only after the
    // interrupted task's terminal hooks (the comment, the re-queue) ran
    w.afterCreate = async (t) => {
      if (t.spec.analysis_of !== 'wi_race') return;
      w.shuttingDown = true;
      void w.face.close();
      await waitFor('the interrupted analysis commented', () => w.hub.commentsOf('wi_race').length > 0);
    };
    w.runner.release();
    await waitFor('the face closed', async () => {
      await w.face.dispatch();
      return w.hub.commentsOf('wi_race').length > 0;
    });
    await w.face.close();
    assert.ok(w.hub.commentsOf('wi_race')[0]!.includes('已重新入队'), w.hub.commentsOf('wi_race')[0]);
    const kept = w.queueEntries();
    assert.equal(kept.length, 1, JSON.stringify(kept));
    assert.equal(kept[0]!.work_item_id, 'wi_race');
    assert.equal(kept[0]!.retries, 1, 'the entry is the re-queue, not the dispatched one');
  } finally {
    await w.dispose();
  }
});

test('a request for a ticket the walk is spawning right now never makes a second analysis (Go add\'s duplicate rule)', T, async () => {
  const w = await new World({ manager: 'fake' }).start();
  try {
    await w.fill(2);
    w.hub.ticket('wi_dup', '## 背景\n\nx\n');
    assert.equal((await w.enqueue('wi_dup')).state, 'queued');
    let again: { state: string } | null = null;
    w.afterCreate = async (t) => {
      if (t.spec.analysis_of === 'wi_dup' && again === null) again = await w.enqueue('wi_dup');
    };
    w.runner.release();
    await waitFor('the queued analysis dispatched', async () => {
      await w.face.dispatch();
      return (await w.tasksOf('wi_dup')).length > 0 && w.queueIDs().length === 0;
    });
    for (let i = 0; i < 5; i++) await w.face.dispatch();
    assert.deepEqual(again, { state: 'queued' });
    assert.equal((await w.tasksOf('wi_dup')).length, 1);
  } finally {
    await w.dispose();
  }
});

// G9FIX (polyforge#286 dev.30, owner ruling 2026-12-05): an analysis the wall budget ended while every attempt failed
// transiently (an upstream outage: ErrorTransientCapped) is re-queued once; a re-queued one capped the same way stops
// for a person; a plain cap still re-queues nothing.
test('G9FIX: an outage-capped analysis is re-queued once, then stops; a plain cap is not re-queued', T, async () => {
  const w = await new World().start();
  try {
    w.hub.ticket('wi_g9_out', '## 背景\n\nx\n\n## Acceptance\n\n- AC1 — carried by build\n');
    const capped = (retries: number, error?: string): Task => ({
      id: 'task_00000000000000a' + retries, spec: { project: 'proj', prompt: 'p', max_duration_ns: 1, max_tokens: 1, analysis_of: 'wi_g9_out', analysis_retries: retries },
      state: StateCapped, created_at: new Date().toISOString(), wall_consumed_ns: 0, tokens_consumed: 0, truncated: true,
      ...(error ? { error } : {}),
    });
    await onAnalysisTaskTerminal(w.face, capped(0, ErrorTransientCapped));
    let c = w.hub.commentsOf('wi_g9_out').at(-1)!;
    for (const want of ['截停', '临时失败', '已重新入队一次']) assert.ok(c.includes(want), `${want}: ${c}`);
    assert.deepEqual(w.queueEntries().map((e) => [e.work_item_id, e.retries]), [['wi_g9_out', 1]]);
    // the re-queued analysis capped by the outage again: no second re-queue
    await onAnalysisTaskTerminal(w.face, capped(1, ErrorTransientCapped));
    c = w.hub.commentsOf('wi_g9_out').at(-1)!;
    for (const want of ['截停', '已自动重排过一次', '不再重排']) assert.ok(c.includes(want), `${want}: ${c}`);
    assert.equal(w.queueEntries().length, 1, 'still only the first re-queue');
    // a plain cap (no outage) comments and re-queues nothing, as before
    await onAnalysisTaskTerminal(w.face, capped(0));
    c = w.hub.commentsOf('wi_g9_out').at(-1)!;
    assert.ok(c.includes('截停') && !c.includes('重新入队') && !c.includes('重排'), c);
    assert.equal(w.queueEntries().length, 1);
  } finally {
    await w.dispose();
  }
});
