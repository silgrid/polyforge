// The saved-host check bridge: status and start-host run through hostop over the saved SSH target with the app key.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { HostStatus } from '@polyforge/host';
import type { NativeDesktop } from '../src/main/remote-install-native.ts';
import { SshStore } from '../src/main/ssh-identity.ts';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import { code, installer, session, sshServer, until } from './remote-install-fixture.ts';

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

async function fixture(saved = true, missing = false) {
  const savedRows = saved ? [{ id: hostId, name: 'box', origin: 'https://box.example:8443' }] : [];
  const server = await sshServer({ exec: script => {
    if (script.includes('hostop.mjs') && script.endsWith("'status'")) return missing
      ? { code: 127, stderr: '/opt/polyforge/current/runtime/bin/node: not found\n' } : { stdout: `${JSON.stringify(status)}\n` };
    if (script.includes('hostop.mjs') && script.endsWith("'start-host'")) return { stdout: '{"started":true}\n' };
    if (script.includes('tail -n 200')) return { stdout: [
      'pf daemon: old verdict', '--- polyforge start 2026-12-16T12:00:00.000Z ---',
      ...Array.from({ length: 25 }, (_, i) => `line ${i}`), 'pf daemon: new verdict', ''].join('\n') };
    return undefined;
  } });
  const rechecked: string[] = [];
  const { core, userData } = installer({
    saved: () => savedRows,
    recheckHost: id => { rechecked.push(id); },
    native: desktop,
  });
  await new SshStore(userData).saveTarget(hostId, server.target);
  const id = await session(core, server);
  return { server, core, id, rechecked, savedRows };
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

test('savedHostCheck and session requests reuse one connection until closed or replaced', async t => {
  const f = await fixture();
  t.after(() => f.server.close());
  assert.deepEqual(await f.core.savedHostCheck(1, hostId, { action: 'status' }), { ok: true, status });
  assert.equal(f.server.open, 1);
  assert.deepEqual(await f.core.savedHostCheck(1, hostId, { action: 'start-host' }), { ok: true, start: { started: true } });
  assert.equal(f.server.open, 1);
  assert.deepEqual(await f.core.savedHostCheck(1, hostId, { action: 'close' }), { ok: true });
  assert.equal(await until(() => f.server.open === 0), true);
  assert.deepEqual(await f.core.nativeAction(1, f.id, { action: 'status' }), { ok: true, status });
  assert.equal(f.server.open, 1);
  assert.deepEqual(await f.core.nativeAction(1, f.id, { action: 'status' }), { ok: true, status });
  assert.equal(f.server.open, 1);
  await f.core.close(1, f.id);
  assert.equal(await until(() => f.server.open === 0), true);
});

test('a dropped reused connection logs in once more on the next request', async t => {
  const f = await fixture();
  t.after(() => f.server.close());
  assert.equal((await f.core.savedHostCheck(1, hostId, { action: 'status' })).ok, true);
  assert.equal(f.server.open, 1);
  f.server.drop();
  assert.equal(await until(() => f.server.open === 0), true);
  assert.deepEqual(await f.core.savedHostCheck(1, hostId, { action: 'status' }), { ok: true, status });
  assert.equal(f.server.open, 1);
});

test('concurrent saved checks share one login and a close racing them leaves no connection', async t => {
  const f = await fixture();
  t.after(() => f.server.close());
  const [first, second] = await Promise.all([
    f.core.savedHostCheck(1, hostId, { action: 'status' }),
    f.core.savedHostCheck(1, hostId, { action: 'status' }),
  ]);
  assert.deepEqual(first, { ok: true, status });
  assert.deepEqual(second, { ok: true, status });
  assert.equal(f.server.open, 1);
  assert.deepEqual(await f.core.savedHostCheck(1, hostId, { action: 'close' }), { ok: true });
  assert.equal(await until(() => f.server.open === 0), true);
  const pending = f.core.savedHostCheck(1, hostId, { action: 'status' });
  assert.deepEqual(await f.core.savedHostCheck(1, hostId, { action: 'close' }), { ok: true });
  assert.equal((await pending).ok, false);
  assert.equal(await until(() => f.server.open === 0), true);
});

test('removing a saved host then checking status drops its reused connection', async t => {
  const f = await fixture();
  t.after(() => f.server.close());
  assert.deepEqual(await f.core.savedHostCheck(1, hostId, { action: 'status' }), { ok: true, status });
  assert.equal(f.server.open, 1);
  f.savedRows.length = 0;
  assert.equal(code(await f.core.savedHostCheck(1, hostId, { action: 'status' })), 'not-found');
  assert.equal(await until(() => f.server.open === 0), true);
});

test('an uninstalled host carries the structured reason from both status paths', async t => {
  const f = await fixture(true, true);
  t.after(() => f.server.close());
  for (const refused of [await f.core.savedHostCheck(1, hostId, { action: 'status' }),
    await f.core.nativeAction(1, f.id, { action: 'status' })]) {
    assert.equal(refused.ok, false);
    assert.deepEqual(refused.ok === false && { code: refused.code, reason: refused.reason, message: refused.message },
      { code: 'remote-failed', reason: 'not-installed', message: WORKSTATION_COPY.check.notInstalled });
  }
});
