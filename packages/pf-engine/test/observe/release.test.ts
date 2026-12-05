// release.test.ts — Go: internal/polyforge/observe/release_test.go (polyforge#286 dev.29 D3d): form ①: the
// runtime's terminal close releases the work item's monitor BEFORE its seal push and SessionEnd (runtime
// Config.ReleaseMonitor → Observe.release). release must settle only once the monitor is gone: its in-flight capsule
// push finished, and nothing it still had queued pushed afterwards — else a monitor push can still reach the hub
// after the close's SessionEnd and be refused "Authentication failed" (the pi#126 GIT-500).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { protocol } from '@polyforge/pf-core/contract';
import { Queue } from '../../src/supervise/index.ts';
import { EvJobStopped } from '../../src/observe/events.ts';
import { newObserve } from '../../src/observe/observe.ts';
import { RTStarted, type PushFunc } from '../../src/observe/monitor.ts';
import { AgentTable, FakeHandle, SEC, T, cleanup, eventsOf, pushed, sleep, soon, tempDir, writeExec } from './fake.ts';

/** Resolves when p settles, or reports false after ms (Go: select on a channel with time.After). */
async function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const r = await Promise.race([p.then(() => true), new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), ms)))]);
  clearTimeout(timer);
  return r;
}

test('TestReleaseDrainsTheInFlightPushAndStopsTheMonitor', T, async (t) => {
  let pushes = 0;
  let signalStarted!: () => void;
  const started = new Promise<void>((resolve) => (signalStarted = resolve));
  let unblock!: () => void;
  const unblocked = new Promise<void>((resolve) => (unblock = resolve));
  const push: PushFunc = async () => {
    pushes++;
    signalStarted();
    await unblocked;
    return pushed('sha');
  };
  const rt = new Queue<protocol.RTMsg>();
  const ob = new Queue<protocol.OBMsg>();
  const agents = new AgentTable();
  const o = await newObserve({ rt, ob, agent: agents.lookup, dataDir: tempDir(t), pollIntervalMs: 5, pushFunc: push });
  const ctl = new AbortController();
  const done = o.run(ctl.signal);
  cleanup(t, async () => {
    unblock(); // TS: a failed assertion must not leave the push (and the monitor's exit, hence the run) hanging
    ctl.abort();
    await done;
  });
  const dir = join(tempDir(t), 'capsule');
  mkdirSync(join(dir, 'runtime-state'), { recursive: true });
  agents.set('wi_rel', new FakeHandle('a'), dir);
  rt.push({ kind: RTStarted, work_item: 'wi_rel', spawn_n: 1 });
  await soon(2 * SEC, 'the monitor', () => o.lookup('wi_rel') !== null);
  const m = o.lookup('wi_rel')!;

  writeExec(m, 1, 's');
  assert.ok(await settlesWithin(started, 5 * SEC), 'the monitor never pushed version 1');
  const released = o.release('wi_rel');
  // The terminal version lands while the push is still in flight.
  writeExec(m, 2, 's');
  assert.ok(!(await settlesWithin(released, 200)), "Release returned while the monitor's push was still in flight");
  unblock();
  assert.ok(await settlesWithin(released, 5 * SEC), 'Release never returned after the in-flight push finished');
  assert.equal(o.lookup('wi_rel'), null, 'the released monitor is still registered');
  await sleep(100); // several ticks: a surviving monitor would push version 2
  assert.equal(pushes, 1, `pushes = ${pushes} after Release, want 1 (no monitor push may follow the release)`);
  const stopped = await eventsOf(m, EvJobStopped);
  assert.equal(stopped.length, 1, `job_stopped events = ${stopped.length}, want 1`);
});
