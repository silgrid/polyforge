// observe.test.ts — Go: internal/polyforge/observe/observe_test.go (polyforge#286 dev.29 D3d): the lifecycle queue
// is consumed directly: a recovery of a work item no monitor watches (a restart's, or a paused record's resume) builds
// the monitor when its agent is live, is dropped when nothing is live, and a recovery behind a start is adopted by
// that start's monitor — whose driver exit then asks for recovery under the adopted derivation.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { protocol } from '@polyforge/pf-core/contract';
import { Queue } from '../../src/supervise/index.ts';
import { newObserve } from '../../src/observe/observe.ts';
import { OBNeedsRecovery, RTRecovered, RTStarted } from '../../src/observe/monitor.ts';
import { AgentTable, FakeHandle, SEC, T, cleanup, soon, tempDir, waitOB } from './fake.ts';

test('TestLifecycleMessagesBuildAndFeedMonitors', T, async (t) => {
  const rt = new Queue<protocol.RTMsg>();
  const ob = new Queue<protocol.OBMsg>();
  const agents = new AgentTable();
  const o = await newObserve({ rt, ob, agent: agents.lookup, dataDir: tempDir(t), pollIntervalMs: 5 });
  const ctl = new AbortController();
  const done = o.run(ctl.signal);
  cleanup(t, async () => {
    ctl.abort();
    await done;
  });
  const capsule = (): string => {
    const dir = join(tempDir(t), 'capsule');
    mkdirSync(join(dir, 'runtime-state'), { recursive: true });
    return dir;
  };

  const resumed = new FakeHandle('resumed');
  agents.set('wi_resumed', resumed, capsule());
  rt.push({ kind: RTRecovered, work_item: 'wi_none', spawn_n: 2 });
  rt.push({ kind: RTRecovered, work_item: 'wi_resumed', spawn_n: 3 });

  const first = new FakeHandle('first');
  const second = new FakeHandle('second');
  agents.set('wi_live', first, capsule());
  rt.push({ kind: RTStarted, work_item: 'wi_live', spawn_n: 1 });
  await soon(2 * SEC, 'the started monitor', () => o.lookup('wi_live') !== null);
  agents.set('wi_live', second, capsule());
  rt.push({ kind: RTRecovered, work_item: 'wi_live', spawn_n: 2 });
  await soon(2 * SEC, 'the recovery adopted', () => o.lookup('wi_live')!.currentSpawn() === 2);

  const m = o.lookup('wi_resumed');
  assert.ok(m !== null && m.currentSpawn() === 3, `a recovery nothing monitored must build the monitor, got ${m === null ? 'null' : `spawn ${m.currentSpawn()}`}`);
  assert.equal(o.lookup('wi_none'), null, 'a recovery with no live agent must not build a monitor');
  second.die();
  const msg = await waitOB(ob, "the adopted derivation's exit");
  assert.ok(
    msg.work_item === 'wi_live' && msg.spawn_n === 2 && msg.kind === OBNeedsRecovery,
    `OB message ${JSON.stringify(msg)}, want needs_recovery of wi_live@2`,
  );
});
