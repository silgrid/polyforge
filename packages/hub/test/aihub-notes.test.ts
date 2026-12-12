// AIHub client, run notes: the request each call puts on the wire — the add
// and the mark signed by the machine identity, the reads on the key alone —
// and the answer it makes of AIHub's.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { AihubClient, type HubExchange, type HubTransport } from '../src/aihub/index.ts';

function recorder(body: string): { transport: HubTransport; got: HubExchange[] } {
  const got: HubExchange[] = [];
  return {
    got,
    transport: {
      async send(x: HubExchange) {
        got.push(x);
        return { status: 200, headers: { 'content-type': ['application/json'] }, body: Buffer.from(body) };
      },
    },
  };
}

const NOTE = JSON.stringify({
  id: 'win_1', work_item_id: 'wi_1', slug: 'alpha#1', kind: 'decision', title: 't', body: 'b', evidence: 'e', step: 'build', round: 1, spawn: 2,
  machine_id: 'm1', noted_at: '2026-12-07T09:00:00Z', created_at: '2026-12-07T09:00:01Z', state: 'open',
});

const header = (x: HubExchange, name: string): string | undefined => {
  for (let i = 0; i + 1 < x.headers.length; i += 2) if (x.headers[i]!.toLowerCase() === name.toLowerCase()) return x.headers[i + 1];
  return undefined;
};

test('addNote and markNote are signed POSTs under the work item', { timeout: 10_000 }, async () => {
  const r = recorder(NOTE);
  const c = new AihubClient('http://hub.invalid', 'k', { transport: r.transport });
  c.setMachineIdentity('m1', generateKeyPairSync('ed25519').privateKey);
  const n = await c.addNote('alpha#1', { kind: 'decision', title: 't', noted_at: '2026-12-07T09:00:00Z', dedup: 'd' });
  assert.deepEqual([n.id, n.state, n.spawn], ['win_1', 'open', 2]);
  await c.markNote('wi_1', 'win_1', { state: 'follow_up', only_open: true });
  assert.equal(r.got[0]!.method, 'POST');
  assert.equal(r.got[0]!.requestURI, '/api/v1/work-items/alpha%231/notes');
  assert.equal(r.got[1]!.requestURI, '/api/v1/work-items/wi_1/notes/win_1/mark');
  assert.equal(JSON.parse(r.got[1]!.body!.toString()).only_open, true);
  for (const x of r.got) assert.equal(header(x, 'X-PF-Machine-ID'), 'm1');
});

test('listNotesRaw sorts the set query parameters; nothing concludes a note', { timeout: 10_000 }, async () => {
  const r = recorder('{"notes":[],"tickets":[]}');
  const c = new AihubClient('http://hub.invalid', 'k', { transport: r.transport });
  await c.listNotesRaw({ state: 'follow_up', milestone: 'rc.2', project: 'alpha' });
  await c.listNotesRaw({});
  assert.equal(r.got[0]!.requestURI, '/api/v1/notes?milestone=rc.2&project=alpha&state=follow_up');
  assert.equal(r.got[1]!.requestURI, '/api/v1/notes');
  assert.equal('resolveNoteRaw' in c, false);
});
