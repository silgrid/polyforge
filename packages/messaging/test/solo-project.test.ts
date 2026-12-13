import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { httpHub } from '../../../test/ts/http-hub.mts';
import { createMailbox, butlerAddress } from '@polyforge/messaging';

test('a single project member can exchange mail between two stations on AIHub', async () => {
  const state = mkdtempSync(join(tmpdir(), 'solo-mail-'));
  const hub = spawn('go', ['run', './testdata/solo.go', state], {
    cwd: import.meta.dirname, stdio: ['pipe', 'pipe', 'inherit'],
  });
  const closed = once(hub, 'close');
  try {
    const lines = createInterface({ input: hub.stdout });
    const first = await lines[Symbol.asyncIterator]().next();
    assert(!first.done, 'AIHub fixture stopped before listening');
    const [url, user] = first.value.split(' ');
    assert(url && user && new URL(url).hostname === '127.0.0.1');
    const scope = { hub: 'local', project: 'alpha' };
    const address = butlerAddress(scope);
    const machines = ['east', 'west'];
    const [east, west] = machines.map(machine => {
      const client = httpHub(url, '');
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
    const list = await httpHub(url, '').listConversations();
    assert(list);
    const { conversations } = JSON.parse(list.toString());
    assert.equal(conversations.length, 1);
    const { kind, name, members, last_seq } = conversations[0];
    assert.deepEqual([kind, name, members, last_seq], ['group', 'agents:alpha', [user], 2]);
  } finally {
    hub.stdin.end();
    const [code] = await closed;
    rmSync(state, { recursive: true, force: true });
    assert.equal(code, 0);
  }
});
