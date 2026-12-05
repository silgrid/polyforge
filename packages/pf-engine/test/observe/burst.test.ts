// burst.test.ts — Go: internal/polyforge/observe/burst_test.go (polyforge#286 dev.29 D3d): a burst of recovery
// requests across many work items while nobody consumes the OB queue: every request must still be delivered (the
// queue never drops), so no work item stays "recovering" with its request lost.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { protocol } from '@polyforge/pf-core/contract';
import { Queue } from '../../src/supervise/index.ts';
import { newObserve } from '../../src/observe/observe.ts';
import { OBNeedsRecovery, RTStarted } from '../../src/observe/monitor.ts';
import { AgentTable, FakeHandle, SEC, T, cleanup, soon, tempDir } from './fake.ts';

const wiName = (i: number): string => `wi_${String(i).padStart(3, '0')}`;

test('TestRecoveryBurstNeverDropped', T, async (t) => {
  const n = 300;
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

  const handles: FakeHandle[] = [];
  for (let i = 0; i < n; i++) {
    const wi = wiName(i);
    const dir = join(tempDir(t), 'capsule');
    mkdirSync(join(dir, 'runtime-state'), { recursive: true });
    handles[i] = new FakeHandle(wi);
    agents.set(wi, handles[i]!, dir);
    rt.push({ kind: RTStarted, work_item: wi, spawn_n: 1 });
  }
  await soon(5 * SEC, 'all monitors registered', () => {
    for (let i = 0; i < n; i++) {
      if (o.lookup(wiName(i)) === null) return false;
    }
    return true;
  });
  for (const h of handles) h.die();
  const seen = new Map<string, number>();
  await soon(10 * SEC, 'every recovery request queued', () => {
    // Queue.Len was deleted with the audit's dead-code sweep; the wait drains through pop and counts distinct work
    // items instead of a size probe.
    for (;;) {
      const m = ob.pop();
      if (m === undefined) return false;
      if (m.kind === OBNeedsRecovery) {
        seen.set(m.work_item, (seen.get(m.work_item) ?? 0) + 1);
        if (seen.size >= n) return true;
      }
    }
  });

  assert.equal(seen.size, n, `recovery requests delivered for ${seen.size} of ${n} work items`);
  for (const [wi, c] of seen) {
    assert.equal(c, 1, `${wi}: ${c} requests, want exactly 1`);
  }
});
