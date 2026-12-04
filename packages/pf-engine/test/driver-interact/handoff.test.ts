// handoff.go's tests (polyforge#286 dev.29 D2d; Go: internal/polyforge/driver/handoff_test.go): the hand-off's
// shape, the cleanup park's flavors and reasons, the step-blocked reason's parts, and the settle — done makes the
// round's pending hub writes in order before the lane moves (a failure parks write_failed and the resume replays only
// what is left), every other status drops them; a gate's fail rewinds charged (or uncharged when it cites the owner)
// with its 回退 event; the owner's statuses act uncharged; a hand-off citing no message of the round parks; and the
// hand-off document's opening.
//
// Go drives these through a whole Run with a fake spawner. Until D2c's loop is on the integration branch, the
// "— settle level" ports below stand in for the loop around one hand-off: they start the step (the loop's
// step_start, which advances the derivation counter), record the dispatch's calls, then call settleHandoff exactly as the loop does with the
// result the fake spawner answers (handoffCall 0); a plain `done` dispatch is the completed step_result.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { capsule } from '@polyforge/pf-core';
import { GoRawJSON } from '@polyforge/pf-core/contract';
import type { Sink } from '../../src/pendingwrites/index.ts';
import { append, executions, handoffPath, labelsOf, read as readLedger, type Handoff, type Op } from '../../src/stepcall/index.ts';
import { renderStepOrderLines } from '../../src/driver/prompt/index.ts';
import {
  agentRewindCount,
  cleanupParkFailedDispatch,
  cleanupParkKeptHandoff,
  cleanupParkNone,
  cleanupParkOpenAsk,
  transition,
  type DriverCore,
  type StepResult,
  type StepSpec,
} from '../../src/driver/state/index.ts';
import {
  BlockerKindWriteFailed,
  CleanupFailedRequiredAction,
  StepBlockedRequiredAction,
  cleanupFailedBlocked,
  cleanupFailedReason,
  cleanupParkFlavorOf,
  handoffShape,
  parkCleanupFailed,
  roundOf,
  settleHandoff,
  stepBlocked,
  stepBlockedParts,
  stepEndedSweep,
  stepOrderLines,
  writeCompletionEvent,
  writeFailedBlocked,
  writeHandoffOpening,
} from '../../src/driver/interact/index.ts';
import { completedResult, gateSpec, mustInit, needs, readExec, spec, testEnv, testLane, type TestEnv } from './helpers.ts';
import type { TestContext } from 'node:test';

function shaped(h: Handoff, stepID = 's', call = 7): StepResult {
  const res: StepResult = { ...completedResult(stepID, 1), outcome: 'completed', output: null, handoff: h, handoffCall: call };
  handoffShape(res);
  return res;
}

test('handoffShape routes each status to the result the transitions take', { timeout: 10_000 }, () => {
  assert.equal(shaped({ status: 'done' }).outcome, 'completed');
  const fail = shaped({ status: 'fail', reason: '  red <&>  ' });
  assert.equal(fail.outcome, 'gate_failed');
  assert.equal(fail.output?.text, '{"fail_reason":"red \\u003c\\u0026\\u003e","verdict":"fail"}', "Go's json.Marshal of the map: sorted, HTML-escaped");
  assert.equal(fail.intent, null);
  const blocked = shaped({ status: 'blocked' });
  assert.equal(blocked.outcome, 'incomplete');
  assert.deepEqual(blocked.blocker, {
    reason: "see artifacts/handoff.md, the section of step s's call 7",
    evidence: "artifacts/handoff.md, the section of step s's call 7",
    required_action: StepBlockedRequiredAction,
  });
  const kept: StepResult = { ...completedResult('s', 1), handoff: { status: 'blocked', reason: 'r' }, blocker: { reason: 'mine' } };
  handoffShape(kept);
  assert.deepEqual(kept.blocker, { reason: 'mine' }, 'a blocker the result carries is kept');
  assert.deepEqual(shaped({ status: 'cancel', per_owner: 'A', reason: 'stop' }).intent, { kind: 'cancel', replyAt: 'A', to: '', reason: 'stop' });
  const waive = shaped({ status: 'waive', per_owner: 'A' });
  assert.equal(waive.outcome, 'gate_failed');
  assert.deepEqual(waive.intent, { kind: 'waive', replyAt: 'A', to: '', reason: "see artifacts/handoff.md, the section of step s's call 7" });
  assert.ok(waive.output !== null);
  assert.deepEqual(shaped({ status: 'rewind', to: 'build', per_owner: 'A', reason: 'x' }).intent, { kind: 'rewind', replyAt: 'A', to: 'build', reason: 'x' });
  const self = shaped({ status: 'rewind', to: 's', per_owner: 'A', reason: 'x' });
  assert.equal(self.outcome, 'intent');
  assert.deepEqual(self.intent, { kind: 'retry', replyAt: 'A', to: '', reason: 'x' }, 'a rewind naming the step itself is the retry intent');
});

test('the cleanup park: each flavor reads back out of its own reason; the blocked-reason predicates', { timeout: 10_000 }, () => {
  for (const f of [cleanupParkKeptHandoff, cleanupParkFailedDispatch, cleanupParkOpenAsk]) {
    const reason = cleanupFailedReason('build', new Error('pid 7 survived'), f);
    assert.ok(cleanupFailedBlocked(reason));
    assert.equal(cleanupParkFlavorOf(reason), f);
    assert.ok(reason.includes("step build ended and its process cleanup could not prove the step's processes gone — pid 7 survived; "));
    assert.ok(reason.endsWith(': ' + CleanupFailedRequiredAction));
  }
  assert.equal(cleanupParkFlavorOf('something else'), cleanupParkNone);
  assert.equal(cleanupFailedReason('s', null, cleanupParkNone).includes('gone — <nil>; : '), true, "Go's %v of a nil error, no continuation");
  assert.ok(writeFailedBlocked('write failed: x') && !writeFailedBlocked('x write failed: '));
  assert.ok(stepBlocked('step blocked: r — evidence: e'));
  assert.deepEqual(stepBlockedParts('step blocked: a — evidence: b — evidence: c'), ['a — evidence: b', 'c'], 'the last separator splits');
  assert.deepEqual(stepBlockedParts('step blocked: no evidence'), ['no evidence', '']);
});

test('stepOrderLines and the opening\'s rendering of them (the last agent step, the gate, skipped)', { timeout: 10_000 }, () => {
  const wf = testLane(3, spec('build'), gateSpec('review', 'build'), spec('merge'));
  const lines = stepOrderLines(wf);
  assert.deepEqual(lines, [
    { id: 'build', gate: false, onFail: '', waivable: false, skipped: false, last: false },
    { id: 'review', gate: true, onFail: 'build', waivable: false, skipped: false, last: false },
    { id: 'merge', gate: false, onFail: '', waivable: false, skipped: false, last: true },
  ]);
  assert.equal(renderStepOrderLines(lines, labelsOf('zh-CN')), '1. `build`\n2. `review`（gate，fail 回退到 `build`）\n3. `merge`（最后一步）\n');
  const skipped = testLane(0, spec('a'), { id: 'b', skippable: true }).withSkipped(['b']);
  assert.deepEqual(
    stepOrderLines(skipped).map((l) => [l.id, l.skipped, l.last]),
    [
      ['a', false, true],
      ['b', true, false],
    ],
  );
  assert.equal(roundOf(null, 'x'), 0);
  assert.equal(roundOf({ steps: { x: { round: 3 } } }, 'x'), 3);
  assert.equal(roundOf({ steps: {} }, 'constructor'), 0, 'own keys only');
});

test('stepEndedSweep runs the hook unless none is bound or the signal ended', { timeout: 10_000 }, async (t) => {
  const { d } = await testEnv(t, [spec('a')]);
  await stepEndedSweep(d, AbortSignal.timeout(1000)); // none bound
  let ran = 0;
  d.cfg.stepEnded = async () => {
    ran++;
    throw new Error('pid 9 survived');
  };
  await assert.rejects(stepEndedSweep(d, AbortSignal.timeout(1000)), /pid 9 survived/);
  const ac = new AbortController();
  ac.abort();
  await stepEndedSweep(d, ac.signal);
  assert.equal(ran, 1, 'a cancelled signal skips the hook');
});

// ---------------------------------------------------------------------------
// The settle (Go: handoffEnv's lanes).

/** Go: hubSink — records each write; failFile refuses that many files. */
class HubSink implements Sink {
  readonly calls: string[] = [];
  failFile = 0;
  async file(_s: AbortSignal | null, op: Op): Promise<string> {
    if (this.failFile > 0) {
      this.failFile--;
      throw new Error('aihub unreachable');
    }
    this.calls.push('file ' + (op.key ?? ''));
    return 'wi_fix_' + (op.key ?? '');
  }
  async attrs(_s: AbortSignal | null, op: Op): Promise<void> {
    const v = op.value instanceof GoRawJSON ? (JSON.parse(op.value.text) as { fix_tickets?: string[] }) : {};
    const ft = v.fix_tickets === undefined ? '<nil>' : `[${v.fix_tickets.join(' ')}]`;
    const cond = (op.if as Record<string, unknown> | null | undefined)?.['integration.state'];
    this.calls.push(`attrs ${op.target ?? ''} ${cond === undefined ? '<nil>' : String(cond)} ${ft}`);
  }
}

interface HandoffEnv extends TestEnv {
  sink: HubSink;
}

/** Go: handoffEnv — wi_ho, the zh-CN agent language, the hub sink, the work item's document. */
async function handoffEnv(t: TestContext, max: number, ...steps: StepSpec[]): Promise<HandoffEnv> {
  const sink = new HubSink();
  const e = await testEnv(t, [], { hubWrites: sink, language: () => 'zh-CN' }, { workflow: testLane(max, ...steps), wiID: 'wi_ho' });
  const { writeFile, mkdir } = await import('node:fs/promises');
  const { dirname } = await import('node:path');
  const p = join(e.dir, capsule.WorkItemJSON);
  await mkdir(dirname(p), { recursive: true });
  await writeFile(
    p,
    '{"id":"wi_ho","slug":"demo-7","project":"proj","goal":"make the demo green","content":"Some background.\\n\\n## Acceptance\\n- AC1 the demo is green\\n- AC2 nothing else breaks\\n\\n## Notes\\nnone\\n"}',
  );
  await mustInit(e.d);
  return { ...e, sink };
}

/** Go: registers — one `pf step hub batch` of the step round recording ops pending (ids <call>.<i>). */
async function registers(dir: string, step: string, round: number, ops: Op[]): Promise<void> {
  const call = await append(dir, { kind: 'call', step, round, verb: 'hub.batch' });
  const withIDs = ops.map((op, i) => ({ ...op, id: `${String(call.seq)}.${i + 1}` }));
  await append(dir, { kind: 'result', step, round, verb: 'hub.batch', call: call.seq, outcome: 'ok', pending: withIDs });
}

/** Go: fileAndMove — file a fix ticket, then move the landed one naming it. */
function fileAndMove(): Op[] {
  return [
    { verb: 'file', key: 'k1', project: 'proj', lane: 'develop', goal: 'fix it', content: 'c' },
    {
      verb: 'attrs',
      target: 'wi_landed',
      name: 'integration',
      value: new GoRawJSON('{"state":"landed","fix_tickets":["key:k1"]}'),
      if: { 'integration.state': 'landed' },
    },
  ];
}

async function execOutcomes(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [id, l] of executions(await readLedger(dir))) out[id] = l.outcome ?? '';
  return out;
}

/** The loop around one dispatch: step_start under n, the dispatch's own calls, then its result. */
async function dispatch(d: DriverCore, step: string, n: number, act?: () => Promise<void>): Promise<void> {
  await transition(d, { kind: 'step_start', stepID: step, model: 'prov/m1', spawnN: n });
  if (act) await act();
}

async function handedOff(d: DriverCore, step: string, n: number, h: Handoff, act?: () => Promise<void>): Promise<boolean> {
  await dispatch(d, step, n, act);
  return settleHandoff(d, AbortSignal.timeout(10_000), step, n, { ...completedResult(step, n), wiID: d.wi.id, output: null, handoff: h, handoffCall: 0 });
}

async function done(d: DriverCore, step: string, n: number): Promise<void> {
  await dispatch(d, step, n);
  await transition(d, { kind: 'step_result', stepID: step, spawnN: n, result: { ...completedResult(step, n), wiID: d.wi.id } });
}

/** The hand-off document ('' before anything wrote it: the loop's opening is not part of a settle-level port). */
const doc = (dir: string): Promise<string> => readFile(handoffPath(dir), 'utf8').catch(() => '');

test('TestHandoffDoneMakesThePendingWritesThenDispatchesTheNext — settle level', { timeout: 20_000, skip: needs('D2c') }, async (t) => {
  const { d, sink, dir } = await handoffEnv(t, 4, spec('collect'), spec('close'));
  assert.equal(await handedOff(d, 'collect', 1, { status: 'done' }, () => registers(dir, 'collect', 1, fileAndMove())), false);
  assert.deepEqual(sink.calls, ['file k1', 'attrs wi_landed landed [wi_fix_k1]'], 'the file, then the move naming the filed ticket');
  for (const [id, o] of Object.entries(await execOutcomes(dir))) assert.equal(o, 'done', `write ${id}`);
  assert.equal(d.exec.steps?.collect?.status, 'done', 'the writes are made before the step is done');
  await done(d, 'close', 2);
  assert.equal(d.exec.steps?.close?.status, 'done', 'the next step ran after the writes (the terminal write is the loop\'s)');
});

test('TestHandoffWriteFailedParksAndTheResumeReplaysOnlyWhatIsLeft — settle level', { timeout: 20_000, skip: needs('D2c') }, async (t) => {
  const { d, sink, dir, log } = await handoffEnv(t, 4, spec('collect'), spec('close'));
  sink.failFile = 1;
  const ops: Op[] = [
    { verb: 'attrs', target: 'wi_a', name: 'integration', value: new GoRawJSON('{"state":"merged"}'), if: { 'integration.state': 'landed' } },
    { verb: 'file', key: 'k1', project: 'proj', lane: 'develop', goal: 'fix it', content: 'c' },
  ];
  assert.equal(await handedOff(d, 'collect', 1, { status: 'done' }, () => registers(dir, 'collect', 1, ops)), true, 'the park stops the run');
  const x = await readExec(d.execPath);
  assert.equal(x.workflow_status, 'blocked');
  assert.ok(writeFailedBlocked(x.blocked_reason ?? '') && x.blocked_reason!.includes('aihub unreachable'), x.blocked_reason);
  assert.deepEqual([x.steps?.collect?.status, Number(x.steps?.collect?.dispatch)], ['in_progress', 1], 'the park keeps the step on its dispatch');
  assert.deepEqual(sink.calls, ['attrs wi_a landed <nil>'], 'the writes before the failure are made, the failed one is not');
  assert.deepEqual(log.of('blocked').slice(-1)[0]!.body.kind, BlockerKindWriteFailed);
  // the owner's resume: the same hand-off settles again and the replay makes only what is left
  await transition(d, { kind: 'unblock', spawnN: 1 });
  assert.equal(
    await settleHandoff(d, AbortSignal.timeout(10_000), 'collect', 1, { ...completedResult('collect', 1), wiID: d.wi.id, handoff: { status: 'done' }, handoffCall: 0 }),
    false,
  );
  assert.deepEqual(sink.calls, ['attrs wi_a landed <nil>', 'file k1']);
  assert.equal(d.exec.steps?.collect?.status, 'done', 'the resume settles without dispatching collect again');
});

test('TestHandoffGateFailRewindsChargedWithItsEvent — settle level', { timeout: 20_000, skip: needs('D2c') }, async (t) => {
  const { d, sink, dir } = await handoffEnv(t, 4, spec('build'), gateSpec('check', 'build'));
  await done(d, 'build', 1);
  await handedOff(d, 'check', 2, { status: 'fail', reason: 'the demo is red' }, () => registers(dir, 'check', 1, fileAndMove()));
  assert.deepEqual(sink.calls, [], "a fail's writes reach aihub");
  for (const [id, o] of Object.entries(await execOutcomes(dir))) assert.equal(o, 'dropped', `write ${id}`);
  const r = d.exec.rewind_stats?.rewinds ?? [];
  assert.deepEqual([r.length, r[0]?.class, r[0]?.to_step, agentRewindCount(r)], [1, capsule.RewindCharged, 'build', 1], 'the rewind is charged');
  const text = await doc(dir);
  for (const want of ['## 事件 · 回退', '`check` 第 1 轮交接 `fail`', '原因：the demo is red', '要重做的步骤（按顺序）：`build` → `check`', '回退次数：1/4']) {
    assert.ok(text.includes(want), `the rewind event lacks ${want}:\n${text}`);
  }
  await done(d, 'build', 3);
  await done(d, 'check', 4);
  await writeCompletionEvent(d);
  assert.equal(d.exec.steps?.check?.status, 'done');
  assert.ok((await doc(dir)).includes('## 事件 · 收尾'), 'the lane completes with its 收尾 event');
});

test('TestHandoffGateFailCitingTheOwnerIsChargedToNothing — settle level', { timeout: 20_000, skip: needs('D2c') }, async (t) => {
  const { d, dir } = await handoffEnv(t, 1, spec('build'), gateSpec('check', 'build'));
  await capsule.appendAsk(dir, { at: '2026-11-11T09:00:00.000000001Z', step: 'check', spawn: 1, kind: capsule.AskKindMessage, text: 'redo it', by: 'owner' });
  await done(d, 'build', 1);
  await handedOff(d, 'check', 2, { status: 'fail', per_owner: '2026-11-11T09:00:00.000000001Z' });
  const r = d.exec.rewind_stats?.rewinds ?? [];
  assert.deepEqual([r.length, r[0]?.class, agentRewindCount(r)], [1, capsule.RewindOwner, 0], 'a fail citing the owner is charged to nothing');
  assert.ok((await doc(dir)).includes('本次依据 owner 的话，不计次数'));
});

test('TestHandoffBlockedParksAndDropsTheWrites — settle level', { timeout: 20_000, skip: needs('D2c') }, async (t) => {
  const { d, sink, dir } = await handoffEnv(t, 4, spec('collect'), spec('close'));
  assert.equal(await handedOff(d, 'collect', 1, { status: 'blocked', reason: 'the registry is down' }, () => registers(dir, 'collect', 1, fileAndMove())), true);
  const x = await readExec(d.execPath);
  const [why, evidence] = stepBlockedParts(x.blocked_reason ?? '');
  assert.equal(x.workflow_status, 'blocked');
  assert.ok(stepBlocked(x.blocked_reason ?? ''));
  assert.deepEqual([why, evidence], ['the registry is down', "artifacts/handoff.md, the section of step collect's call 0"]);
  assert.deepEqual(sink.calls, []);
  assert.deepEqual(await execOutcomes(dir), { '1.1': 'dropped', '1.2': 'dropped' });
});

test('TestHandoffOwnerStatusesActWithoutCharge — settle level', { timeout: 30_000, skip: needs('D2c') }, async (t) => {
  const at = '2026-11-11T09:30:00.000000001Z';
  const cases: [name: string, h: Handoff, check: (x: capsule.Execution, text: string) => void][] = [
    [
      'cancel',
      { status: 'cancel', per_owner: at, reason: 'the owner stops it' },
      (x, text) => {
        assert.ok(x.cancel_requested, 'cancel requested');
        assert.ok(text.includes('## 事件 · 收尾') && text.includes('owner 取消'), text);
      },
    ],
    ['waive', { status: 'waive', per_owner: at }, (x) => assert.deepEqual([x.steps?.check?.status, (x.rewind_stats?.rewinds ?? []).length], ['done', 0])],
    [
      'rewind to an earlier step',
      { status: 'rewind', to: 'build', per_owner: at },
      (x, text) => {
        const r = x.rewind_stats?.rewinds ?? [];
        assert.deepEqual([r.length, r[0]?.class, agentRewindCount(r)], [1, capsule.RewindOwner, 0]);
        assert.ok(text.includes('## 事件 · 回退') && text.includes('要重做的步骤（按顺序）：`build` → `check`'), text);
      },
    ],
    [
      'rewind to itself',
      { status: 'rewind', to: 'check', per_owner: at },
      (x, text) => {
        assert.equal((x.rewind_stats?.rewinds ?? []).length, 0);
        assert.equal(x.current_step, 'check');
        assert.ok(text.includes('要重做的步骤（按顺序）：`check`'), text);
      },
    ],
  ];
  for (const [name, h, check] of cases) {
    await t.test(name, async (t) => {
      const { d, sink, dir } = await handoffEnv(t, 0, spec('build'), { ...gateSpec('check', 'build'), waivable: true }, spec('ship'));
      await capsule.appendAsk(dir, { at, step: 'check', spawn: 1, kind: capsule.AskKindMessage, text: "the owner's words", by: 'owner' });
      await done(d, 'build', 1);
      await handedOff(d, 'check', 2, h, () => registers(dir, 'check', 1, fileAndMove()));
      assert.deepEqual(sink.calls, []);
      const o = await execOutcomes(dir);
      assert.deepEqual([o['1.1'], o['1.2']], ['dropped', 'dropped']);
      check(await readExec(d.execPath), await doc(dir));
    });
  }
});

test('TestHandoffCitingNoMessageOfTheRoundParks — settle level', { timeout: 20_000, skip: needs('D2c') }, async (t) => {
  const other = '2026-11-11T09:30:00.000000001Z';
  const { d, dir } = await handoffEnv(t, 0, spec('build'), { ...gateSpec('check', 'build'), waivable: true }, spec('ship'));
  await capsule.appendAsk(dir, { at: other, step: 'build', spawn: 1, kind: capsule.AskKindMessage, text: "another step's word", by: 'owner' });
  await done(d, 'build', 1);
  assert.equal(await handedOff(d, 'check', 2, { status: 'waive', per_owner: other }), true);
  const x = await readExec(d.execPath);
  assert.equal(x.workflow_status, 'blocked');
  assert.ok(x.blocked_reason!.includes(`citing the owner message ${other}, which the record no longer holds for its round`), x.blocked_reason);
  assert.deepEqual([x.steps?.check?.status, Number(x.steps?.check?.dispatch), (x.rewind_stats?.rewinds ?? []).length], ['in_progress', 2, 0]);
});

test('TestHandoffDocumentOpensAtTheClaim — opening level', { timeout: 20_000, skip: needs('D2c') }, async (t) => {
  const { d, dir } = await handoffEnv(t, 3, spec('build'), gateSpec('review', 'build'), spec('merge'));
  await writeHandoffOpening(d);
  const text = await doc(dir);
  for (const want of [
    '# demo-7 · 交接文档',
    '| 工单 | demo-7 (`wi_ho`) |',
    '| 项目 | proj |',
    '| 目标 | make the demo green |',
    '## 验收清单（工单原文）\n\n- AC1 the demo is green\n- AC2 nothing else breaks\n',
    '## 车道步骤顺序\n\n1. `build`\n2. `review`（gate，fail 回退到 `build`）\n3. `merge`（最后一步）\n',
    '回退次数上限（max_rewinds）：3',
  ]) {
    assert.ok(text.includes(want), `the opening lacks ${want}:\n${text}`);
  }
  assert.ok(!text.includes('## Notes') && text.split('# demo-7 · 交接文档').length === 2, 'the acceptance section alone, once');
  await writeHandoffOpening(d);
  assert.equal(await doc(dir), text, 'the opening is written once');
});

test('parkCleanupFailed parks cleanup_failed with the flavor of its path', { timeout: 20_000, skip: needs('D2c') }, async (t) => {
  const { d, log } = await handoffEnv(t, 4, spec('collect'), spec('close'));
  await dispatch(d, 'collect', 1);
  assert.equal(await parkCleanupFailed(d, 'collect', new Error('pid 4 survived'), cleanupParkOpenAsk), true);
  const x = await readExec(d.execPath);
  assert.equal(x.workflow_status, 'blocked');
  assert.equal(cleanupParkFlavorOf(x.blocked_reason ?? ''), cleanupParkOpenAsk);
  assert.deepEqual(log.of('blocked').slice(-1)[0]!.body, { step: 'collect', reason: x.blocked_reason, kind: 'cleanup_failed', report: false });
});
