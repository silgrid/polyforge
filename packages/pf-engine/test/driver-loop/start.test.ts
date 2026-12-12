// The driver's agent handle (polyforge#286 dev.29 D2c, Go start_test.go): terminate joins run()'s exit, is
// bounded, and the exit signal fires once run() returned. D2e adds TestStartForwardsStepCandidates and
// TestStartWiresDriverEventsAndSupervisionLink: start() over a materialized lane with a scripted process spawner
// (no process runs; the adapter's wait polls the call ledger until terminate).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import * as workflow from '@polyforge/pf-core/workflow';
import type { Handle as SpawnHandle, Params, Spawner } from '../../../session/src/spawn/index.ts';
import { Link, type StepStarted } from '../../../session/src/supervise/index.ts';
import { Handle, finishHandle, start } from '../../src/driver/loop/start.ts';
import { contractBlocked } from '../../src/driver/prompt/index.ts';
import { extDef, writeStepHeader } from '../driver-prompt/helpers.ts';
import { EventLog, waitUntil } from './helpers.ts';

// Go: TestTerminateJoinsDriverExit — terminate must wait (bounded) until the driver actually returned.
test('TestTerminateJoinsDriverExit', { timeout: 10_000 }, async () => {
  let cancelled = false;
  const h = new Handle(null, () => (cancelled = true), 'driver-1');
  const canceled = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
  let closed = false;
  setTimeout(() => {
    closed = true;
    finishHandle(h, canceled);
  }, 150);
  const start = Date.now();
  await h.terminate(5_000); // a cancellation is a clean exit
  assert.ok(cancelled, 'terminate cancels the run');
  assert.ok(Date.now() - start >= 140, 'terminate returned before the driver exited');
  assert.ok(closed);
  assert.equal(h.done(), true);
  assert.equal(h.alive(), false);
  await h.exit();
});

// Go: TestTerminateBoundedWhenDriverNeverExits — a wedged driver answers the bound, loudly.
test('TestTerminateBoundedWhenDriverNeverExits', { timeout: 10_000 }, async () => {
  const h = new Handle(null, () => undefined, 'driver-1');
  await assert.rejects(h.terminate(40), /^Error: driver: did not exit within 40ms$/);
  assert.equal(h.alive(), true);
});

test('terminate answers a run error that is not the cancellation', { timeout: 10_000 }, async () => {
  const h = new Handle(null, () => undefined, 'driver-3');
  const boom = new Error('driver: execution init failed: disk full');
  finishHandle(h, boom);
  await assert.rejects(h.terminate(1_000), (e) => e === boom);
  assert.equal(h.startedAt(), 'driver-3');
  assert.equal(h.pid(), process.pid);
});

test('a handle without a driver refuses owner messages (Go errNoDriver)', { timeout: 10_000 }, async () => {
  const h = new Handle(null, () => undefined, 'driver-1');
  await assert.rejects(
    h.ownerMessage(AbortSignal.timeout(1_000), 'hi', 'owner'),
    /^Error: driver: no driver runs this work item: its lane snapshot cannot run on this pf — another workflow contract version, or keys this pf does not know \(blocked, kind contract\)$/,
  );
});

/** Go startStepHandle: a derivation that stays alive until terminated. */
class StartStepHandle implements SpawnHandle {
  pid(): number {
    return 0;
  }
  startedAt(): string {
    return 'fake';
  }
  alive(): boolean {
    return true;
  }
  done(): boolean {
    return false;
  }
  async terminate(): Promise<void> {}
}

/** Go startSpawner: a scripted spawn.Spawner that records every spawn's params and parks the derivation. */
class StartSpawner implements Spawner {
  readonly params: Params[] = [];
  async spawn(_signal: AbortSignal, p: Params): Promise<SpawnHandle> {
    this.params.push(p);
    return new StartStepHandle();
  }
  last(): Params {
    return this.params[this.params.length - 1]!;
  }
}

/** The capsule both Start tests run over: lane wf (the given front) with step fix and the probe step header. */
async function startCapsule(front: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'd2e-start-'));
  const bundle = join(dir, 'workflows', 'wf');
  await writeStepHeader(join(dir, 'workflows'));
  await mkdir(join(bundle, 'steps'), { recursive: true });
  const header = `contract: ${workflow.ContractVersion}\nname: wf\ndescription: test lane wf\n`; // workflowtest.Header
  await writeFile(join(bundle, workflow.WorkflowFile), header + front);
  await writeFile(join(bundle, 'steps', 'fix.md'), extDef('fix', 'do the fix\n'));
  return dir;
}

// polyforge#286 dev.30 PARKKEY: a relaunch over a snapshot a newer pf wrote (a step key this pf does not know, after
// a rollback) parks the capsule blocked kind contract and runs nothing, instead of failing on the adapter's strict load.
test('start over a snapshot with an unknown key parks it blocked (kind contract) and spawns nothing', { timeout: 20_000 }, async () => {
  const dir = await startCapsule('steps:\n  - { id: fix, newer_key: x }\n');
  const sp = new StartSpawner();
  const ctl = new AbortController();
  try {
    const h = await start(ctl.signal, { wi: 'wi_newer', capsuleDir: dir, bundleName: 'wf', spawnN: 1, spawner: sp });
    assert.equal(h.done(), true, 'no driver behind the handle');
    await h.exit();
    const ex = JSON.parse(await readFile(join(dir, 'runtime-state', 'execution.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(ex['workflow_status'], 'blocked');
    const reason = String(ex['blocked_reason']);
    assert.ok(contractBlocked(reason) && reason.includes('steps[0](fix).newer_key') && reason.includes('upgrade pf'), reason);
    assert.equal(sp.params.length, 0, 'nothing was dispatched');
    await assert.rejects(h.ownerMessage(AbortSignal.timeout(1_000), 'hi', 'owner'), /no driver runs this work item: its lane snapshot cannot run on this pf/);
  } finally {
    ctl.abort();
    await rm(dir, { recursive: true, force: true });
  }
});

// Go: TestStartForwardsStepCandidates — the driver's FIRST dispatch pins its model from the effective list the
// runtime supplied (the post-precedence compose), not the bundle's own list.
test('TestStartForwardsStepCandidates', { timeout: 20_000 }, async () => {
  const dir = await startCapsule('defaults:\n  model_candidates: [pi:bundle-weak]\nsteps:\n  - { id: fix }\n');
  const sp = new StartSpawner();
  const ctl = new AbortController();
  let h: Handle | null = null;
  try {
    h = await start(ctl.signal, {
      wi: 'wi_pass',
      capsuleDir: dir,
      bundleName: 'wf',
      sessionHandle: 'fp123',
      spawnN: 1,
      spawner: sp,
      compose: async () => new Map([['fix', ['pi:eff-a', 'pi:eff-b']]]),
    });
    await waitUntil('the first dispatch', () => sp.params.length > 0);
    assert.equal(sp.last().model, 'eff-a', 'the first dispatch model is the effective head eff-a');
    // the Start's session handle names the dispatch (spawn token and capsule transcript)
    const p = sp.last();
    assert.equal(p.sessionHandle, 'fp123');
    assert.equal(basename(p.transcriptPath ?? ''), 'session-fp123.jsonl');
  } finally {
    await h?.terminate(2_000).catch(() => undefined);
    ctl.abort();
    await rm(dir, { recursive: true, force: true });
  }
});

// Go: TestStartWiresDriverEventsAndSupervisionLink — the driver's events reach the log the daemon supplied and the
// step_started fact reaches the work item's link, carrying the dispatch's model, harness and thresholds.
test('TestStartWiresDriverEventsAndSupervisionLink', { timeout: 20_000 }, async () => {
  const dir = await startCapsule('steps:\n  - { id: fix }\n');
  const sp = new StartSpawner();
  const log = new EventLog();
  const link = new Link('wi_wire');
  const ctl = new AbortController();
  let h: Handle | null = null;
  try {
    h = await start(ctl.signal, {
      wi: 'wi_wire',
      capsuleDir: dir,
      bundleName: 'wf',
      spawnN: 1,
      spawner: sp,
      log,
      link,
      compose: async () => new Map([['fix', ['pi:m-a']]]),
    });
    await waitUntil('the step_started event in the supplied log', () => log.count('step_started') > 0);
    let started: StepStarted | null = null;
    await waitUntil('the step_started fact on the link', () => {
      for (const f of link.facts.drain()) if (f.kind === 'step_started') started = f;
      return started !== null;
    });
    const st = started! as StepStarted;
    assert.deepEqual([st.step, st.model, st.harness, st.spawnN], ['fix', 'm-a', 'pi', 1], `step_started fact = ${JSON.stringify(st)}`);
    const th = st.thresholds;
    assert.ok(
      (th.stepTimeoutMs ?? 0) > 0 && (th.toolMs ?? 0) > 0 && (th.silenceMs ?? 0) > 0,
      `the fact must carry the thresholds, got ${JSON.stringify(th)}`,
    );
  } finally {
    await h?.terminate(2_000).catch(() => undefined);
    ctl.abort();
    await rm(dir, { recursive: true, force: true });
  }
});
