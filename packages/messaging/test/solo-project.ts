import assert from 'node:assert/strict';
import { join } from 'node:path';
import { AihubClient } from '@polyforge/hub';
import { createMailbox, butlerAddress } from '@polyforge/messaging';

const [, , url, state] = process.argv;
assert(url && state && new URL(url).hostname === '127.0.0.1');
const scope = { hub: 'local', project: 'alpha' };
const address = butlerAddress(scope);
const machines = ['east', 'west'];
const [east, west] = machines.map(machine => {
  const client = new AihubClient(url);
  return createMailbox({
    state: join(state, machine),
    bus: { publish() {}, snapshotOf() {} },
    network: () => ({ client, machine, machines }),
    projectOf: () => undefined,
    async deliver() { assert.fail('no session recipient'); },
  });
});
assert(east && west);
const butler = east.for({ kind: 'butler' }, scope);
const owner = west.for({ kind: 'user' }, scope);
const { id } = await butler.send(address, 'owner@west', { text: 'Ready?' });
await west.poll(scope);
const [question] = await owner.inbox('owner', { unread: true });
assert.equal(question?.id, id);
assert.equal(question?.from, `${address}@east`);
assert.equal(question?.text, 'Ready?');
await owner.ack('owner', id, 'Yes');
await east.poll(scope);
const replies = await butler.inbox(address, { unread: true });
assert.deepEqual(replies.map(m => [m.from, m.text]), [['owner@west', 'Yes']]);
