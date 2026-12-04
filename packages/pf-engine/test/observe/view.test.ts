// view.test.ts — Go: internal/polyforge/observe/view_test.go (polyforge#286 dev.29 D3d): the events-file JSONL shape.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { protocol } from '@polyforge/pf-core/contract';
import { EvJobStarted, EventsDir, readEventsFile } from '../../src/observe/events.ts';
import { FakeHandle, SEC, T, bodyOf, newTestMonitor, soon } from './fake.ts';

/**
 * Go: ReadEventsDir — every entry of every events file under <dataDir>/events, ordered by `at`.
 * TS: ReadEventsDir is not ported (TS-SPLIT §9.1 E-2), so the test reads the files itself through readEventsFile.
 */
async function readEventsDir(dataDir: string): Promise<protocol.EventEntry[]> {
  const dir = join(dataDir, EventsDir);
  const out: protocol.EventEntry[] = [];
  for (const name of (await readdir(dir)).sort()) out.push(...(await readEventsFile(join(dir, name))));
  const at = (e: protocol.EventEntry): number => Date.parse(e.at);
  return out.sort((a, b) => at(a) - at(b)); // Array.prototype.sort is stable (Go: sort.SliceStable)
}

test('TestEventsFileShapeIsJSONLEventEntry', T, async (t) => {
  const h = new FakeHandle('att_1');
  const { m } = await newTestMonitor(t, h);
  // a driver event lands in the same durable log through the daemon's binding (the driver's EventLogger IS
  // EventLog.append)
  await m.log.append('wi_test', 'needs_input', { question_id: 'q_file', step: 'code' });

  // The durable record: every entry exists as ONE JSONL line under the daemon data dir, parseable as
  // protocol.EventEntry.
  await soon(SEC, 'needs_input event persisted', async () => {
    let entries: protocol.EventEntry[];
    try {
      entries = await readEventsDir(dirname(m.log.dir));
    } catch {
      return false;
    }
    return entries.some((e) => e.kind === 'needs_input' && e.work_item === 'wi_test' && e.at !== '');
  });
  const entries = await readEventsDir(dirname(m.log.dir));
  let started = false;
  for (const e of entries) {
    switch (e.kind) {
      case EvJobStarted:
        started = true;
        break;
      case 'needs_input':
        assert.equal(bodyOf(e)?.question_id, 'q_file', `needs_input body: ${JSON.stringify(e.body)}`);
        break;
    }
    assert.equal(e.work_item, 'wi_test', `event must carry its work item: ${JSON.stringify(e)}`);
  }
  assert.ok(started, "job_started must be in the work item's file");
});
