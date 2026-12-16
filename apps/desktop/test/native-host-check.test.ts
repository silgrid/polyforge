// The saved-host check bridge: status and start-host run through hostop over the saved SSH target with the app key.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HostStatus } from '@polyforge/host';
import type { NativeDesktop } from '../src/main/remote-install-native.ts';
import { SshStore } from '../src/main/ssh-identity.ts';
import { code, installer, session, sshServer } from './remote-install-fixture.ts';

const hostId = 'r-0123456789abcdef';
const version = '0.3.0-rc.5';
const status: HostStatus = {
  v: 1, account: 'root', installed: true, current: version, hold: true, hostOp: null,
  supervisor: { running: false },
  services: { aihub: { running: false }, station: { running: false } },
  ports: { page: { port: 8443, listening: false }, preview: { port: 8444, listening: false }, aihub: { port: 8420, listening: false } },
  logs: { supervisor: '', station: '', aihub: '' },
};
const desktop: NativeDesktop = {
  clientVersion: version,
  version: async () => ({ version, minClient: '0.3.0-rc.4' }),
  confirm: async () => true,
  confirmRequest: async () => true,
  catalogue: async () => null,
};

async function fixture(saved = true) {
  const server = await sshServer({ exec: script => {
    if (script.includes('hostop.mjs') && script.endsWith("'status'")) return { stdout: `${JSON.stringify(status)}\n` };
    if (script.includes('hostop.mjs') && script.endsWith("'start-host'")) return { stdout: '{"started":true}\n' };
    if (script.includes('tail -n 200')) return { stdout: [
      'pf daemon: old verdict', '--- polyforge start 2026-12-16T12:00:00.000Z ---',
      ...Array.from({ length: 25 }, (_, i) => `line ${i}`), 'pf daemon: new verdict', ''].join('\n') };
    return undefined;
  } });
  const rechecked: string[] = [];
  const { core, userData } = installer({
    saved: () => saved ? [{ id: hostId, name: 'box', origin: 'https://box.example:8443' }] : [],
    recheckHost: id => { rechecked.push(id); },
    native: desktop,
  });
  await new SshStore(userData).saveTarget(hostId, server.target);
  const id = await session(core, server);
  return { server, core, id, rechecked };
}

test('savedHostCheck runs status and start-host on the saved target and schedules a recheck after starting', async t => {
  const f = await fixture();
  t.after(() => f.server.close());
  assert.deepEqual(await f.core.savedHostCheck(1, hostId, { action: 'status' }), { ok: true, status });
  assert.deepEqual(f.rechecked, []);
  assert.deepEqual(await f.core.savedHostCheck(1, hostId, { action: 'start-host' }), { ok: true, start: { started: true } });
  assert.deepEqual(f.rechecked, [hostId]);
  assert.equal(code(await f.core.savedHostCheck(1, 'r-ffffffffffffffff', { action: 'status' })), 'not-found');
  assert.equal(code(await f.core.savedHostCheck(1, hostId, { action: 'install' })), 'not-found');
});

test('savedHostCheck without a saved target answers not-found', async t => {
  const f = await fixture(false);
  t.after(() => f.server.close());
  assert.equal(code(await f.core.savedHostCheck(1, hostId, { action: 'status' })), 'not-found');
  assert.deepEqual(f.rechecked, []);
});

test('nativeAction status, start-host and station-log reuse the session flow', async t => {
  const f = await fixture();
  t.after(() => f.server.close());
  const check = await f.core.nativeAction(1, f.id, { action: 'status' });
  assert.deepEqual(check, { ok: true, status });
  const started = await f.core.nativeAction(1, f.id, { action: 'start-host', hostId });
  assert.deepEqual(started, { ok: true, start: { started: true } });
  assert.deepEqual(f.rechecked, [hostId]);
  const log = await f.core.nativeAction(1, f.id, { action: 'station-log' });
  assert.equal(log.ok && log.stationLog?.includes('pf daemon: new verdict'), true);
  assert.equal(log.ok && log.stationLog?.includes('old verdict'), false);
  assert.equal(code(await f.core.nativeAction(1, f.id, { action: 'continue' })), 'not-found');
});
