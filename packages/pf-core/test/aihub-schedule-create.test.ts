// AIHub client, a schedule's create: signed with the machine identity, carrying its source stamp, its idempotency key
// and a fresh nonce each call — the same create sent twice within one second (a rerun after a crash) must never be
// refused as a signature replay — and the answer's idempotency echo read.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { AihubClient, type HubExchange } from '../src/aihub/index.ts';

const WI = JSON.stringify({ id: 'wi_1', slug: 'alpha#1', project: 'alpha', goal: 'g', status: 'ready' });

test('two identical signed creates differ on the wire by their nonce', { timeout: 10_000 }, async () => {
  const got: HubExchange[] = [];
  const c = new AihubClient('http://hub.invalid', 'k', {
    transport: {
      async send(x: HubExchange) {
        got.push(x);
        return { status: got.length === 1 ? 201 : 200, headers: { 'content-type': ['application/json'], 'x-pf-idempotency': [got.length === 1 ? 'created' : 'replayed'] }, body: Buffer.from(WI) };
      },
    },
  });
  c.setMachineIdentity('m1', generateKeyPairSync('ed25519').privateKey);
  const req = { project: 'alpha', goal: 'g', idempotency_key: 'schedule:s:b1' };
  const a = await c.createWorkItemIdempotent(req, 'schedule:s');
  const b = await c.createWorkItemIdempotent(req, 'schedule:s');
  assert.deepEqual([a.created, b.created], [true, false]);
  const [x, y] = got.map((e) => JSON.parse(e.body!.toString()) as Record<string, string>);
  assert.equal(x!.source, 'schedule:s');
  assert.equal(x!.idempotency_key, 'schedule:s:b1');
  assert.ok(x!.nonce && y!.nonce && x!.nonce !== y!.nonce, 'each signed create carries its own nonce');
  assert.notEqual(got[0]!.body!.toString(), got[1]!.body!.toString());
});
