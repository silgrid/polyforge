// carries: apps/desktop/src/main/remote-install.ts
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { nativeIntentKey } from '../src/main/remote-install-native.ts';
import type { NativeDesktop } from '../src/main/remote-install-native.ts';
import { NativeRemote } from '../src/shared/native-remote.ts';
import { SshStore } from '../src/main/ssh-identity.ts';
import { fingerprint } from '../src/main/ssh-session.ts';
import { installer, session, sshServer } from './remote-install-fixture.ts';
const hostId = 'r-0123456789abcdef', version = '0.3.0-rc.5', opId = 'op_20261211T093000Z_ab12';
const source = { type: 'channel', sha256: 'a'.repeat(64) } as const;
const desktop: NativeDesktop = { clientVersion: '0.3.0-rc.5', version: async () => ({ version, minClient: '0.3.0-rc.4' }),
  confirm: async () => true, confirmRequest: async () => true, catalogue: async () => null };
test('card start launches only the prepared upgrade without another confirmation', async t => {
  const server = await sshServer();
  t.after(() => server.close());
  const confirm = t.mock.fn(async () => false);
  const { core, userData } = installer({ saved: () => [{ id: hostId, name: 'box', origin: 'https://box.example:8443' }], native: { ...desktop, confirm } });
  await new SshStore(userData).saveTarget(hostId, server.target);
  await session(core, server);
  const prepared = t.mock.method(NativeRemote.prototype, 'prepared', async () => null);
  prepared.mock.mockImplementationOnce(async () => ({ version, source: { type: 'channel', channel: 'rc' } } as const));
  const start = t.mock.method(NativeRemote.prototype, 'start', async () => {});
  const result = await core.nativeUpdate(hostId, 'start');
  assert.equal(prepared.mock.callCount(), 1);
  assert.equal(confirm.mock.callCount(), 0);
  assert.equal(result.ok, true);
  assert.deepEqual(start.mock.calls.map(call => call.arguments), [[{ kind: 'upgrade', version }]]);
  const missing = await core.nativeUpdate(hostId, 'start');
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'not-found');
  assert.equal(start.mock.callCount(), 1);
  assert.equal(confirm.mock.callCount(), 0);
});
test('a management poll that reads committed upgrade first hands the same result to the update card once', async t => {
  const state = { v: 1, id: opId, kind: 'upgrade', cmd: ['fixture'], pid: 42, pidStart: '1',
    bootId: '10000000-2000-3000-4000-500000000000', attempt: 1, phase: 'running', step: 'commit',
    client: 'desktop', source, to: version, from: '0.3.0-rc.4', startedAt: '2026-12-16T12:00:00Z' };
  const committed = `${JSON.stringify({ t: '2026-12-16T12:00:01Z', attempt: 1, step: 'commit', ev: 'committed' })}\n`;
  const server = await sshServer({ exec: script => {
    if (script.includes('hostop-read') && script.includes('host-op.json')) return { stdout: JSON.stringify(state) };
    if (script.includes('hostop-read') && script.includes(`/ops/${opId}.jsonl`)) return { stdout: committed };
    return undefined;
  } });
  t.after(() => server.close());
  const { core, userData } = installer({ saved: () => [{ id: hostId, name: 'box', origin: 'https://box.example:8443' }], native: desktop });
  await new SshStore(userData).saveTarget(hostId, server.target);
  const dir = join(userData, 'native-operations'), key = nativeIntentKey(server.target, { algorithm: 'ssh-ed25519', fingerprint: fingerprint(server.blob) });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, `${key}.json`), JSON.stringify({ savedAt: new Date().toISOString(), op: { id: opId, kind: 'upgrade', to: version,
    client: 'desktop', releaseDir: `/opt/polyforge/releases/${version}`, releaseSource: source } }), { mode: 0o600 });
  const id = await session(core, server);
  const first = await core.nativeAction(1, id, { action: 'poll' });
  assert.equal(first.ok, true); assert.equal(first.progress?.status, 'committed');
  assert.deepEqual(first.progress?.op, { id: opId, kind: 'upgrade' }); assert.equal(existsSync(join(dir, `${key}.json`)), false);
  const second = await core.nativeUpdate(hostId, 'poll');
  assert.equal(second.ok, true); assert.equal(second.progress?.status, 'committed'); assert.deepEqual(second.progress?.op, first.progress?.op);
  const third = await core.nativeUpdate(hostId, 'poll');
  assert.equal(third.ok, true); assert.equal(third.progress, null);
});
test('local host update card: this Mac\'s own page gets the local update, another host\'s page still goes over its SSH login', async () => {
  const asked: string[] = [];
  const prepared = { version, source: { type: 'channel', channel: 'rc' } } as const;
  const { core } = installer({ native: desktop, localUpdate: async action => { asked.push(action); return { ok: true, prepared }; } });
  for (const action of ['check', 'start', 'poll']) assert.deepEqual(await core.nativeUpdate('local', action), { ok: true, prepared });
  assert.deepEqual(asked, ['check', 'start', 'poll']);
  assert.equal((await core.nativeUpdate('local', 'uninstall')).ok, false);
  // No saved SSH login: the refusal is the SSH path's own, not the local host's answer.
  for (const id of [hostId, undefined]) assert.equal((await core.nativeUpdate(id, 'check')).ok, false);
  assert.equal(asked.length, 3);
  // An app without a local host has nothing to answer.
  assert.equal((await installer({ native: desktop }).core.nativeUpdate('local', 'check')).ok, false);
});
