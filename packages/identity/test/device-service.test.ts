import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPS } from '@polyforge/contract';
import { authorize } from '../src/authorize.ts';
import { Auth } from '../src/auth.ts';
import { createDevices } from '../src/devices.ts';

const host = { kind: 'user' } as const;
const open = { kind: 'none' } as const;
const origin = new URL('https://device.invalid');
const signal = new AbortController().signal;

test('a web claim consumes one ticket and removing the device ends its login', t => {
  const state = mkdtempSync(join(tmpdir(), 'paired-'));
  t.after(() => rmSync(state, { recursive: true }));
  const auth = new Auth('fixture');
  let revoked = 0;
  const devices = createDevices({ auth, state, password: 'fixture', revoked: () => revoked++ });
  const { token } = auth.issue([]);
  const { url } = devices.pair(host, { token, origin, body: {} }, signal);
  const body = { ticket: url.split('#v1.')[1], platform: 'web', name: 'phone' };
  const claim = () => devices.claim(open, { body, origin, previous: [] }, signal);
  const { session, answer } = claim();
  assert.equal('credential' in answer, false);
  assert.equal(auth.device(session.token), answer.deviceId);
  assert.throws(claim, { code: 'HTTP-401' });
  const device = { kind: 'device' } as const;
  const pair = OPS.find(op => op.path === '/api/devices/pairing' && op.method === 'POST')!;
  assert.equal(authorize(device, pair), false);
  assert.equal(authorize(host, pair), true);
  assert.equal(devices.list(device, { token: session.token }, signal).devices[0].current, true);
  devices.remove(device, { id: answer.deviceId }, signal);
  assert.equal(revoked, 1);
  assert.equal(auth.active(session.token), false);
  assert.equal(auth.active(token), true);
});
