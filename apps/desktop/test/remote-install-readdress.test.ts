// A committed readdress moves the saved host record before the saved intent is cleared: a failed record update keeps
// the intent so the wizard/manage poll and the host page's update-card poll both retry it.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { nativeIntentKey } from '../src/main/remote-install-native.ts';
import type { NativeDesktop } from '../src/main/remote-install-native.ts';
import { SshStore } from '../src/main/ssh-identity.ts';
import { fingerprint } from '../src/main/ssh-session.ts';
import { code, installer, session, sshServer } from './remote-install-fixture.ts';

const hostId = 'r-0123456789abcdef';
const version = '0.3.0-rc.5';
const opId = 'op_20261211T093000Z_ab12';
const source = { type: 'channel', sha256: 'a'.repeat(64) } as const;
const oldOrigin = 'https://old.example:8443';
const newOrigin = 'https://new.example:8443';
const desktop: NativeDesktop = {
  clientVersion: '0.3.0-rc.5',
  version: async () => ({ version, minClient: '0.3.0-rc.4' }),
  confirm: async () => true,
  confirmRequest: async () => true,
  catalogue: async () => null,
};

async function fixture() {
  const state = { v: 1, id: opId, kind: 'readdress', cmd: ['fixture'], pid: 42, pidStart: '1',
    bootId: '10000000-2000-3000-4000-500000000000', attempt: 1, phase: 'running', step: 'readdress-commit',
    client: 'desktop', source, from: version, startedAt: '2026-12-16T12:00:00Z' };
  const committed = `${JSON.stringify({ t: '2026-12-16T12:00:01Z', attempt: 1, step: 'readdress-commit', ev: 'committed' })}\n`;
  const server = await sshServer({ exec: script => {
    if (script.includes('hostop-read') && script.includes('host-op.json')) return { stdout: JSON.stringify(state) };
    if (script.includes('hostop-read') && script.includes(`/ops/${opId}.jsonl`)) return { stdout: committed };
    if (script.includes('hostop-pid')) return { stdout: `${state.bootId}\nabsent\n` };
    if (script.includes("'cat'") && script.includes('/host/tls/server.crt')) return { code: 1 };
    if (script.includes("'cat'") && script.includes('/host/host.json')) return { stdout: JSON.stringify({ origin: newOrigin }) };
    return undefined;
  } });
  const updates: { id: string; record: { origin: string; cert?: string } }[] = [];
  let attempts = 0;
  const { core, userData } = installer({
    saved: () => [{ id: hostId, name: 'box', origin: oldOrigin }],
    readdressed: async (id, record) => { attempts++; if (attempts === 1) throw new Error('disk full'); updates.push({ id, record }); },
    native: desktop,
  });
  await new SshStore(userData).saveTarget(hostId, server.target);
  const dir = join(userData, 'native-operations');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const intentPath = join(dir, `${nativeIntentKey(server.target, { algorithm: 'ssh-ed25519', fingerprint: fingerprint(server.blob) })}.json`);
  writeFileSync(intentPath, JSON.stringify({ savedAt: new Date().toISOString(), op: {
    id: opId, kind: 'readdress', from: version, address: 'new.example', client: 'desktop',
    releaseDir: `/opt/polyforge/releases/${version}`, releaseSource: source } }), { mode: 0o600 });
  return { server, core, intentPath, updates, get attempts() { return attempts; } };
}

test('a failed readdress record update keeps the intent and the next poll retries it before clearing', async t => {
  const f = await fixture();
  t.after(() => f.server.close());
  const id = await session(f.core, f.server);
  const first = await f.core.nativeAction(1, id, { action: 'poll' });
  assert.equal(code(first), 'remote-failed');
  assert.equal(f.attempts, 1);
  assert.equal(existsSync(f.intentPath), true);
  assert.deepEqual(f.updates, []);
  const second = await f.core.nativeAction(1, id, { action: 'poll' });
  assert.equal(second.ok, true);
  assert.equal(f.attempts, 2);
  assert.equal(existsSync(f.intentPath), false);
  assert.deepEqual(f.updates, [{ id: hostId, record: { origin: newOrigin } }]);
});

test('the update card poll applies a committed readdress and retries the saved record after a failure', async t => {
  const f = await fixture();
  t.after(() => f.server.close());
  await session(f.core, f.server);
  const first = await f.core.nativeUpdate(hostId, 'poll');
  assert.equal(code(first), 'remote-failed');
  assert.equal(existsSync(f.intentPath), true);
  assert.deepEqual(f.updates, []);
  const second = await f.core.nativeUpdate(hostId, 'poll');
  assert.equal(second.ok, true);
  assert.equal(existsSync(f.intentPath), false);
  assert.deepEqual(f.updates, [{ id: hostId, record: { origin: newOrigin } }]);
});
