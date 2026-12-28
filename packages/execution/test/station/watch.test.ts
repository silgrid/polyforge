// carries: packages/execution/src/station/watch.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AihubClient } from '@polyforge/hub';
import { GoRawJSON } from '@polyforge/kernel';
import { remoteWatch } from '../../src/station/watch.ts';

test('a ticket another host holds is read there while it runs, is paused or is parked, and a queued one is not', async () => {
  const local = { work_item: 'wi_remote', known: false, events: [], last_seq: 0 };
  const snapshot = { ...local, known: true };
  const status = async (status: string) => {
    const client = {
      getWorkItem: async () => ({ id: 'wi_remote', project: 'p', status, updated_at: 'now' }),
      progressQuery: async () => ({ holder_machine: 'remote', snapshot: new GoRawJSON(JSON.stringify(snapshot)) }),
    } as unknown as AihubClient;
    return remoteWatch(client, { kind: 'user', profile: '' }, local, 0);
  };
  for (const held of ['running', 'paused', 'parked']) assert.deepEqual(await status(held), { ...snapshot, holder_machine: 'remote' }, held);
  assert.deepEqual(await status('ready'), local);
});
