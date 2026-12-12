// The Run loop (polyforge#286 dev.29 D2c): ports of internal/polyforge/driver/driver_test.go by name — sequencing,
// the terminal and crashed-start loads, gate rewind and terminate, the incomplete park and the owner resume, the
// cancellation, the stale fence, the interrupted archive's tree hash and the fast-path inputs. D2e adds
// TestLoadWorkflowFromBundle: the lane loaded from the bundle and the driver built over the default bundle path.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as capsule from '../../../execution/src/capsule/index.ts';
import * as config from '../../../settings/src/index.ts';
import * as workflow from '@polyforge/pf-core/workflow';
import {
  CauseGateFailRewind,
  CauseInfraFailure,
  CauseSupersededByRewind,
  FailDaemonRestart,
  FailExitModel,
  isStaleFence,
  loadWorkflow,
  skeletonExecution,
  StatusBlocked,
  StatusCompleted,
  StatusFailedGate,
  StatusRunning,
  treeHashSeams,
} from '../../src/driver/state/index.ts';
import { StatusDone } from '../../src/stepcall/index.ts';
import { newDriver, prepareDispatch, resumeCurrent, run, snapshot, spawnN } from '../../src/driver/loop/driver.ts';
import { writeLane } from '../driver-state/helpers.ts';
import { done, EventLog, FakeSpawner, gateFAIL, gateSpec, handoffOf, incomplete, runEnv, spec, testLane, waitUntil } from './helpers.ts';

const bg = (): AbortSignal => AbortSignal.timeout(15_000);

async function readExec(path: string): Promise<capsule.Execution> {
  return JSON.parse(await readFile(path, 'utf8')) as capsule.Execution;
}

async function writeExec(path: string, exec: capsule.Execution): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(exec, null, 2));
}

async function tmp(): Promise<[string, () => Promise<void>]> {
  const dir = await mkdtemp(join(tmpdir(), 'd2c-drv-'));
  return [dir, () => rm(dir, { recursive: true, force: true })];
}

test('TestRunHappyPathSequencesAndCompletes', { timeout: 20_000 }, async () => {
  const env = await runEnv([spec('a'), spec('b')], (c) => void (c.link = null));
  try {
    env.sp.script = [done(), done()];
    await run(env.d, bg());
    assert.equal(env.sp.dispatched().length, 2);
    const exec = await readExec(env.execPath);
    assert.deepEqual([exec.workflow_status, exec.current_step], [StatusCompleted, 'b']);
    assert.deepEqual([exec.steps?.a?.status, exec.steps?.b?.status], [capsule.StepDone, capsule.StepDone]);
    assert.equal(Number(exec.version), 6, 'init + start/result a + start/result b + terminal');
    assert.equal(spawnN(env.d), 2);
  } finally {
    await env.cleanup();
  }
});

test('TestRunTerminalFileStopsImmediately', { timeout: 20_000 }, async () => {
  const [dir, cleanup] = await tmp();
  try {
    const execPath = join(dir, capsule.ExecutionJSON);
    const exec = skeletonExecution({ id: 'wi_run' }, testLane(0, spec('a')));
    exec.workflow_status = StatusCompleted;
    exec.steps!.a!.status = capsule.StepDone;
    exec.version = 7;
    await writeExec(execPath, exec);
    const sp = new FakeSpawner();
    const d = await newDriver({ wi: { id: 'wi_run', capsuleDir: dir, bundleName: 'b' }, execPath, workflow: testLane(4, spec('a')), spawner: sp });
    await run(d, bg());
    assert.deepEqual(sp.dispatched(), [], 'a terminal workflow dispatches nothing');
    assert.equal(Number((await readExec(execPath)).version), 7, 'no writes on a terminal load');
  } finally {
    await cleanup();
  }
});

test('TestRunResumeOfCrashedInProgressStep', { timeout: 20_000 }, async () => {
  const [dir, cleanup] = await tmp();
  try {
    const execPath = join(dir, capsule.ExecutionJSON);
    const exec = skeletonExecution({ id: 'wi_run' }, testLane(0, spec('a')));
    exec.steps!.a!.status = capsule.StepInProgress;
    exec.current_step = 'a';
    exec.version = 2;
    await writeExec(execPath, exec);
    const sp = new FakeSpawner([done()]);
    const d = await newDriver({ wi: { id: 'wi_run', capsuleDir: dir, bundleName: 'b' }, execPath, workflow: testLane(4, spec('a')), spawner: sp });
    await run(d, bg());
    assert.equal(sp.dispatched().length, 1);
    assert.equal(sp.spawns[0]!.resume, true, 'the crashed step re-dispatches as a resume');
    const final = await readExec(execPath);
    assert.equal(final.workflow_status, StatusCompleted);
    assert.ok(Number(final.version) > 2, 'the resumed run keeps bumping the version');
  } finally {
    await cleanup();
  }
});

test('TestRunGateFailRewindRecovers', { timeout: 20_000 }, async () => {
  const env = await runEnv([spec('build'), spec('polish'), gateSpec('check', 'build')], (c) => void (c.link = null));
  try {
    env.sp.script = [done(), done(), gateFAIL(), done(), done(), done()];
    await run(env.d, bg());
    assert.deepEqual(env.sp.dispatched(), [
      'build@1(resume=false)',
      'polish@2(resume=false)',
      'check@3(resume=false)',
      'build@4(resume=true)',
      'polish@5(resume=false)',
      'check@6(resume=false)',
    ]);
    assert.equal(env.sp.spawns[3]!.rewindResume, true, 'the rewind re-entry is a rewind resume');
    const g = env.sp.spawns[5]!;
    assert.ok(!g.resume && g.fresh, 'a gate re-entered after its own gate-fail rewind dispatches fresh');
    const exec = await readExec(env.execPath);
    assert.equal(exec.workflow_status, StatusCompleted);
    for (const [id, cause] of [
      ['build', CauseGateFailRewind],
      ['polish', CauseSupersededByRewind],
    ] as const) {
      assert.ok(
        exec.steps?.[id]?.attempts?.some((a) => a.cause === cause && a.rewind_gate === 'check'),
        `${id} carries its ${cause} archive`,
      );
    }
    assert.equal(Number(exec.rewind_stats?.count), 1);
  } finally {
    await env.cleanup();
  }
});

test('TestRunGateFailTerminate', { timeout: 20_000 }, async () => {
  const env = await runEnv([spec('a'), { id: 'check', gate: true }], (c) => void (c.link = null));
  try {
    env.sp.script = [done(), gateFAIL()];
    await run(env.d, bg());
    assert.equal(env.sp.dispatched().length, 2);
    const exec = await readExec(env.execPath);
    assert.deepEqual([exec.workflow_status, exec.steps?.check?.status], [StatusFailedGate, capsule.StepInProgress]);
  } finally {
    await env.cleanup();
  }
});

test('TestRunIncompleteParksBlocked', { timeout: 20_000 }, async () => {
  const env = await runEnv([spec('a'), spec('b')], (c) => void (c.link = null));
  try {
    env.sp.script = [done(), incomplete()];
    await run(env.d, bg());
    let exec = await readExec(env.execPath);
    assert.deepEqual([exec.workflow_status, exec.current_step, exec.steps?.b?.status], [StatusBlocked, 'b', capsule.StepInProgress]);
    assert.equal(exec.steps?.a?.status, capsule.StepDone);
    await resumeCurrent(env.d);
    assert.equal((await readExec(env.execPath)).workflow_status, StatusRunning, 'the resume writes running back');
    env.sp.script = [done()];
    await run(env.d, bg());
    exec = await readExec(env.execPath);
    assert.equal(exec.workflow_status, StatusCompleted);
    await assert.rejects(resumeCurrent(env.d), /^Error: driver: resume is the owner's blocked-step verdict; workflow is "completed"$/);
  } finally {
    await env.cleanup();
  }
});

test('TestResumeCurrentLedgerHonest', { timeout: 20_000 }, async () => {
  const env = await runEnv([spec('a'), spec('b')], (c) => void (c.link = null));
  try {
    env.sp.script = [done(), incomplete()];
    await run(env.d, bg());
    const pre = env.sp.dispatched().length;
    await resumeCurrent(env.d);
    const mid = await readExec(env.execPath);
    assert.equal(mid.workflow_status, StatusRunning);
    assert.equal(mid.steps?.b?.status, capsule.StepInProgress, 'the verdict keeps the position frozen');
    env.sp.script = [done()];
    await run(env.d, bg());
    assert.equal(env.sp.dispatched().length, pre + 1, 'the owner resume re-dispatches the frozen step exactly once');
    assert.equal(env.sp.spawns[pre]!.resume, true);
    assert.equal(env.sp.spawns[pre]!.spawnN, 3, 'no phantom derivation between the verdict and the dispatch');
    assert.equal((await readExec(env.execPath)).steps?.b?.status, capsule.StepDone);
  } finally {
    await env.cleanup();
  }
});

test('TestRunContextCancelDuringDispatch', { timeout: 20_000 }, async () => {
  const env = await runEnv([spec('a')], (c) => void (c.link = null));
  try {
    env.sp.script = [{ hold: true }];
    const ctl = new AbortController();
    const p = run(env.d, ctl.signal).then(
      () => null,
      (e: unknown) => e,
    );
    await waitUntil('the dispatch to start', () => env.sp.dispatched().length === 1);
    ctl.abort();
    const err = await p;
    let canceled = false;
    for (let e: unknown = err; e; e = (e as { cause?: unknown }).cause) if ((e as Error).name === 'AbortError') canceled = true;
    assert.ok(canceled, `run surfaces the cancellation: ${String(err)}`);
    assert.equal(env.sp.runs[0]!.terminated, true, 'the orphaned dispatch is torn down');
  } finally {
    await env.cleanup();
  }
});

test('TestRunStaleResultFenceRejected', { timeout: 20_000 }, async () => {
  const env = await runEnv([spec('a')], (c) => void (c.link = null));
  try {
    env.sp.script = [{ res: { spawnN: 99, handoff: handoffOf(StatusDone) } }];
    await assert.rejects(run(env.d, bg()), (e) => isStaleFence(e), 'a stale hand-off stops run on the fence');
    assert.equal(snapshot(env.d).steps?.a?.status, capsule.StepInProgress, 'the record is untouched');
  } finally {
    await env.cleanup();
  }
});

test('TestRunInterruptedArchiveComputesTreeHash', { timeout: 20_000 }, async () => {
  const old = treeHashSeams.fn;
  treeHashSeams.fn = async () => 'run-interrupted-hash';
  const [dir, cleanup] = await tmp();
  try {
    const execPath = join(dir, capsule.ExecutionJSON);
    await writeExec(execPath, {
      capsule_id: 'cap_wi_run',
      work_item_id: 'wi_run',
      workflow_status: 'running',
      current_step: 's',
      steps: { s: { status: capsule.StepInProgress, step_started_at: '2026-09-20T08:00:00Z', dispatch: 1 } },
      version: 1,
    });
    const d = await newDriver({
      wi: { id: 'wi_run', capsuleDir: dir, bundleName: 'b' },
      execPath,
      workflow: testLane(4, spec('s')),
      spawner: new FakeSpawner([done()]),
      log: new EventLog(),
      interrupted: { detail: FailDaemonRestart },
    });
    await run(d, bg());
    const at = (await readExec(execPath)).steps?.s?.attempts ?? [];
    assert.ok(at.length > 0, 'an archive');
    assert.deepEqual([at[0]!.tree_hash, at[0]!.failure_cause], ['run-interrupted-hash', FailDaemonRestart]);
  } finally {
    treeHashSeams.fn = old;
    await cleanup();
  }
});

test('TestPrepareDispatchCarriesTreeHashAndTrigger', { timeout: 20_000 }, async () => {
  const [dir, cleanup] = await tmp();
  try {
    const execPath = join(dir, capsule.ExecutionJSON);
    await writeExec(execPath, {
      capsule_id: 'cap_wi_run',
      work_item_id: 'wi_run',
      workflow_status: 'running',
      current_step: 's',
      steps: {
        s: {
          status: capsule.StepInProgress,
          candidate: 'pi:a',
          attempts: [{ cause: CauseInfraFailure, failure_cause: FailExitModel, interrupted_at: '2026-09-20T08:00:02Z', tree_hash: 'abc' }],
          supervision: { next_dispatch: capsule.NextDispatchFresh },
        },
      },
    });
    const d = await newDriver({
      wi: { id: 'wi_run', capsuleDir: dir, bundleName: 'b' },
      execPath,
      workflow: testLane(4, spec('s')),
      spawner: new FakeSpawner(),
      log: new EventLog(),
    });
    const [sp] = prepareDispatch(d, 's');
    assert.deepEqual(
      [sp.fresh, sp.retryTriggered, sp.recordedTreeHash, sp.recordedAttemptAt],
      [true, true, 'abc', '2026-09-20T08:00:02Z'],
    );
  } finally {
    await cleanup();
  }
});

test('TestLoadWorkflowFromBundle', { timeout: 20_000 }, async () => {
  const front = `max_rewinds: 3
defaults:
  model_candidates: [pi:prov/a, pi:prov/b]
steps:
  - id: spec
  - id: code
    model_candidates: [pi:prov/c]
  - id: check
    gate: true
    on_fail:
      target: code
`;
  const [root, cleanRoot] = await tmp();
  const [caps, cleanCaps] = await tmp();
  try {
    const wf = await loadWorkflow(writeLane(root, 'mybundle', front));
    assert.equal(wf.maxRewinds, 3, 'budget (workflow contract 3)');
    assert.deepEqual(
      wf.steps.map((s) => s.id),
      ['spec', 'code', 'check'],
      'order is the declaration order',
    );
    assert.equal(wf.steps[2]!.onFail?.target, 'code', 'on_fail target');

    // The driver built over the bundle directory resolves paths by default and picks candidates on dispatch.
    const sp = new FakeSpawner([done(), done(), done()]);
    writeLane(join(caps, capsule.DirWorkflows), 'mybundle', front);
    // the bundle's lists reach the dispatch through the claim-time composition, exactly as the runtime builds them
    const lane = workflow.loadStrict(join(caps, capsule.DirWorkflows, 'mybundle'));
    const d = await newDriver({
      wi: { id: 'wi_l', capsuleDir: caps, bundleName: 'mybundle' },
      spawner: sp,
      compose: async () => config.composeCandidates(lane, null, 'p', null, {}, null),
    });
    await run(d, bg());
    assert.equal(sp.spawns[0]!.model, 'prov/a', 'the first dispatch uses candidate 1 of the defaults chain');
    assert.equal(sp.spawns[1]!.model, 'prov/c', 'the step-level chain wins');
    assert.equal(sp.spawns[2]!.model, 'prov/a', 'the defaults chain for the gate');
  } finally {
    await cleanRoot();
    await cleanCaps();
  }
});
