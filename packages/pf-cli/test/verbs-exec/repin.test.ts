// repin.test.ts — `pf resume --lane-version` on an AIHub without the workflow registry (polyforge#301 REG-SCOPE,
// owner 12-06): the refusal names which absence it is (the fleet/live probe), never "too old" for a current AIHub
// whose database awaits the registry upgrade, and the work item stays as it was.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AihubError, type AihubClient } from '@polyforge/pf-core/aihub';
import type { api } from '@polyforge/pf-core/contract';
import type { CliContext } from '../../src/kernel/context.ts';
import { repinLane } from '../../src/verbs/exec/verbs_daemon.ts';

const T = { timeout: 10_000 };
const plain404 = () => Promise.reject(new AihubError('HTTP-404', 'HTTP 404: 404 page not found\n'));
const wi = { lane_pin: { source: 'public', name: 'alpha', version: 1, hash: 'sha256:x' } } as unknown as api.WorkItem;
const cli = { stderr: { write: () => true } } as unknown as CliContext;

for (const [name, fleetLive, want] of [
  ['a current AIHub whose database lacks the registry', () => Promise.resolve({ machines: [] }), /needs public workflows, and this AIHub has not enabled public workflows yet \(its database awaits the registry upgrade\)/],
  ['an AIHub whose program predates the registry', plain404, /needs public workflows, and this AIHub's program predates public workflows \(its administrator upgrades it\)/],
] as const) {
  test(`resume --lane-version: ${name}`, T, async () => {
    const hub = { repinWorkItem: plain404, fleetLive } as unknown as AihubClient;
    await assert.rejects(repinLane(cli, hub, 'wi_1', 'proj#1', wi, 2), (e: Error) => {
      assert.match(e.message, want);
      assert.match(e.message, /; proj#1 is unchanged$/);
      return true;
    });
  });
}
