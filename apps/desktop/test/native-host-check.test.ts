// The saved-host check bridge: status and start-host run through hostop over the saved SSH target with the app key.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { HostStatus } from '@polyforge/host';
import { hostBusyMessage, hostReady, hostVerdict } from '../src/shared/host-ready.ts';
import type { NativeDesktop } from '../src/main/remote-install-native.ts';
import { SshStore } from '../src/main/ssh-identity.ts';
import { fingerprint } from '../src/main/ssh-session.ts';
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
  const { core, userData } = installer({ saved: () => savedRows, native: desktop });
  await new SshStore(userData).saveTarget(hostId, server.target);
  const id = await session(core, server);
  assert.equal(await until(() => server.open === 0), true);
  return { server, core, id, savedRows };
}

test('savedHostCheck runs status and start-host on the saved target without an extra recheck probe', async t => {
  const f = await fixture();
  t.after(() => f.server.close());
  assert.deepEqual(await f.core.savedHostCheck(1, hostId, { action: 'status' }), { ok: true, status });
  assert.deepEqual(await f.core.savedHostCheck(1, hostId, { action: 'start-host' }), { ok: true, start: { started: true } });
  assert.equal(f.server.execs.filter(exec => exec.script.includes('hostop.mjs')).length, 2);
  assert.equal(code(await f.core.savedHostCheck(1, 'r-ffffffffffffffff', { action: 'status' })), 'not-found');
  assert.equal(code(await f.core.savedHostCheck(1, hostId, { action: 'install' })), 'not-found');
});

test('concurrent start-host requests for one saved host run once and a failure allows retry', async t => {
  let calls = 0, fail = true;
  const server = await sshServer({ exec: script => {
    if (script.includes('hostop.mjs') && script.endsWith("'start-host'")) {
      calls++;
      return fail ? { code: 127, stderr: 'missing' } : { stdout: '{"started":true}\n' };
    }
    return undefined;
  } });
  t.after(() => server.close());
  const savedRows = [{ id: hostId, name: 'box', origin: 'https://box.example:8443' }];
  const { core, userData } = installer({ saved: () => savedRows, native: desktop });
  await new SshStore(userData).saveTarget(hostId, server.target);
  await session(core, server);
  const [first, second] = await Promise.all([
    core.savedHostCheck(1, hostId, { action: 'start-host' }),
    core.savedHostCheck(1, hostId, { action: 'start-host' }),
  ]);
  assert.equal(first.ok, false); assert.equal(second.ok, false); assert.equal(calls, 1);
  fail = false;
  assert.deepEqual(await core.savedHostCheck(1, hostId, { action: 'start-host' }), { ok: true, start: { started: true } });
  assert.equal(calls, 2);
});

test('savedHostCheck without a saved target answers not-found', async t => {
  const f = await fixture(false);
  t.after(() => f.server.close());
  assert.equal(code(await f.core.savedHostCheck(1, hostId, { action: 'status' })), 'not-found');
});

test('nativeAction status, start-host and station-log reuse the session flow', async t => {
  const f = await fixture();
  t.after(() => f.server.close());
  const check = await f.core.nativeAction(1, f.id, { action: 'status' });
  assert.deepEqual(check, { ok: true, status });
  const started = await f.core.nativeAction(1, f.id, { action: 'start-host', hostId });
  assert.deepEqual(started, { ok: true, start: { started: true } });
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

type HeldClient = { _sock: { writable: boolean }; emit(name: string, ...args: unknown[]): boolean };
/** Drops the server's side of `connection` and holds back the client's notice of it: commands fail, `alive` stays true. */
async function dropUnnoticed(server: Awaited<ReturnType<typeof fixture>>['server'], connection: unknown) {
  const held = connection as { alive: boolean; client: HeldClient };
  const emit = held.client.emit.bind(held.client);
  held.client.emit = (name, ...args) => name === 'end' || name === 'close' ? true : emit(name, ...args);
  server.drop();
  assert.equal(await until(() => server.open === 0 && !held.client._sock.writable), true);
  assert.equal(held.alive, true);
}

for (const path of ['savedHostCheck', 'nativeAction'] as const) {
  const act = (f: Awaited<ReturnType<typeof fixture>>, action: string) => path === 'savedHostCheck'
    ? f.core.savedHostCheck(1, hostId, { action }) : f.core.nativeAction(1, f.id, { action });
  const connectionOf = (f: Awaited<ReturnType<typeof fixture>>) => {
    const core = f.core as unknown as Record<'savedChecks' | 'sessions', Map<string, { connection?: unknown }>>;
    return (path === 'savedHostCheck' ? core.savedChecks.get(`1:${hostId}`) : core.sessions.get(f.id))?.connection;
  };
  const hostops = (f: Awaited<ReturnType<typeof fixture>>, action: string) =>
    f.server.execs.filter(exec => exec.script.includes('hostop.mjs') && exec.script.endsWith(`'${action}'`)).length;

  test(`${path}: a read-only action on a dropped connection not yet noticed logs in once more and succeeds`, async t => {
    const f = await fixture();
    t.after(() => f.server.close());
    assert.equal((await act(f, 'status')).ok, true);
    const logins = f.server.logins;
    await dropUnnoticed(f.server, connectionOf(f));
    assert.deepEqual(await act(f, 'status'), { ok: true, status });
    assert.equal(f.server.logins, logins + 1);
    assert.equal(hostops(f, 'status'), 2);
  });

  test(`${path}: a changing action on a dropped connection not yet noticed is tried once, with no new login`, async t => {
    const f = await fixture();
    t.after(() => f.server.close());
    assert.equal((await act(f, 'status')).ok, true);
    const logins = f.server.logins;
    await dropUnnoticed(f.server, connectionOf(f));
    assert.equal(code(await act(f, 'start-host')), 'remote-failed');
    assert.equal(f.server.logins, logins);
    assert.equal(hostops(f, 'start-host'), 0);
  });

  test(`${path}: a command that ran and failed keeps the connection and its error`, async t => {
    const f = await fixture(true, true);
    t.after(() => f.server.close());
    const first = await act(f, 'status');
    assert.equal(first.ok === false && first.reason, 'not-installed');
    const logins = f.server.logins;
    assert.deepEqual(await act(f, 'status'), first);
    assert.equal(f.server.logins, logins);
    assert.equal(hostops(f, 'status'), 2);
  });
}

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

test('an ordinary account over a root install gets root-install from both status paths', async t => {
  const server = await sshServer({ exec: script => {
    if (script.includes("'getent' 'passwd' 'fixture'")) return { stdout: 'fixture:x:1000:1000::/home/fixture:/bin/bash\n' };
    if (script.includes("'readlink' '--' '/opt/polyforge/current'")) return { stdout: `releases/${version}\n` };
    if (script.includes('hostop.mjs') && script.endsWith("'status'")) return { code: 127 };
    return undefined;
  } });
  t.after(() => server.close());
  const target = { ...server.target, user: 'fixture' };
  const { core, userData } = installer({ saved: () => [{ id: hostId, name: 'box', origin: 'https://box.example:8443' }], native: desktop });
  await new SshStore(userData).saveTarget(hostId, target);
  mkdirSync(join(server.authorized, '..'), { recursive: true });
  writeFileSync(server.authorized, `${(await core.identity()).publicKey}\n`);
  const connected = await core.connect(1, { ...target, auth: { method: 'key' }, trust: fingerprint(server.blob) });
  assert.equal(connected.ok, true, JSON.stringify(connected));
  const id = (connected as { session: string }).session;
  for (const refused of [await core.savedHostCheck(1, hostId, { action: 'status' }),
    await core.nativeAction(1, id, { action: 'status' })]) {
    assert.equal(refused.ok, false);
    assert.deepEqual(refused.ok === false && { code: refused.code, reason: refused.reason, message: refused.message },
      { code: 'remote-failed', reason: 'root-install', message: WORKSTATION_COPY.wizard.rootInstallBlocked });
  }
});

const notRunningStatus: HostStatus = { ...status, hold: false, hostOp: null, supervisor: { running: false } };
const readyStatus: HostStatus = { ...status, hold: false, hostOp: null, supervisor: { running: true }, services: { aihub: { running: true }, station: { running: true } },
  ports: { page: { port: 8443, listening: true }, preview: { port: 8444, listening: false }, aihub: { port: 8420, listening: false } } };
const savedChecksOf = (core: unknown) => (core as { savedChecks: Map<string, unknown> }).savedChecks;
async function recoverFixture(options: { saved?: boolean; target?: boolean; denyKey?: boolean } = {}) {
  const savedRows = options.saved === false ? [] : [{ id: hostId, name: 'box', origin: 'https://box.example:9543' }];
  let statusCalls = 0;
  const server = await sshServer({ exec: script => {
    if (script.includes('hostop.mjs') && script.endsWith("'status'")) return { stdout: `${JSON.stringify(statusCalls++ === 0 ? notRunningStatus : readyStatus)}\n` };
    if (script.includes('hostop.mjs') && script.endsWith("'start-host'")) return { stdout: '{"started":true}\n' };
    return undefined;
  } });
  const { core, userData } = installer({ saved: () => savedRows, native: desktop });
  mkdirSync(join(server.authorized, '..'), { recursive: true });
  writeFileSync(server.authorized, `${(await core.identity()).publicKey}\n`);
  if (options.target !== false) await new SshStore(userData).saveTarget(hostId, server.target);
  await core.close(1, await session(core, server));
  assert.equal(await until(() => server.open === 0), true);
  if (options.denyKey) writeFileSync(server.authorized, '');
  return { server, core };
}
test('hostReady requires station, AIHub and the listening page port', () => {
  assert.equal(hostReady(readyStatus), true);
  assert.equal(hostReady({ ...readyStatus, services: { ...readyStatus.services, aihub: { running: false } } }), false);
  assert.equal(hostReady({ ...readyStatus, ports: { ...readyStatus.ports, page: { port: 8443, listening: false } } }), false);
});
test('hostVerdict takes the first that holds: install, operation, pause, supervisor, services, reachability', () => {
  const op = (ownerAlive: boolean) => ({ id: 'op-1', kind: 'upgrade', phase: 'running', step: 'start', attempt: 1, client: 'desktop', ownerAlive }) as HostStatus['hostOp'];
  // Each step mends the first thing wrong with the one before, everything after it still broken.
  const broken: HostStatus = { ...notRunningStatus, installed: false, hostOp: op(true), hold: true };
  assert.equal(hostVerdict(broken, true), 'not-installed');
  assert.equal(hostVerdict({ ...broken, installed: true, current: null }, true), 'not-installed');
  assert.equal(hostVerdict({ ...broken, installed: true }, true), 'busy');
  assert.equal(hostVerdict({ ...broken, installed: true, hostOp: op(false) }, true), 'interrupted');
  assert.equal(hostVerdict({ ...broken, installed: true, hostOp: null }, true), 'held');
  assert.equal(hostVerdict(notRunningStatus, true), 'stopped');
  assert.equal(hostVerdict({ ...notRunningStatus, supervisor: { running: true } }, true), 'failed');
  for (const down of [{ services: { ...readyStatus.services, station: { running: false } } }, { services: { ...readyStatus.services, aihub: { running: false } } },
    { ports: { ...readyStatus.ports, page: { port: 8443, listening: false } } }]) assert.equal(hostVerdict({ ...readyStatus, ...down }, true), 'failed');
  assert.equal(hostVerdict(readyStatus, true), 'unreachable');
  assert.equal(hostVerdict(readyStatus, false), 'ok');
});
test('hostBusyMessage names a held host', () => {
  assert.equal(hostBusyMessage({ ...readyStatus, hold: true }), WORKSTATION_COPY.hostCheck.holdBody);
});
test('recoverSaved starts an offline saved host with the app key and releases its temporary connection', async t => {
  const f = await recoverFixture(); t.after(() => f.server.close());
  assert.deepEqual(await f.core.recoverSaved(hostId), { ok: true, outcome: { kind: 'started' } });
  assert.equal(await until(() => f.server.open === 0), true); assert.equal(savedChecksOf(f.core).size, 0);
});
test('recoverSaved without a saved row or saved target answers not-found and opens no SSH connection', async t => {
  const noRow = await recoverFixture({ saved: false }); t.after(() => noRow.server.close());
  assert.equal(code(await noRow.core.recoverSaved(hostId)), 'not-found');
  assert.equal(noRow.server.execs.length, 0);
  assert.equal(code(await noRow.core.recoverSaved('r-ffffffffffffffff')), 'not-found');
  const noTarget = await recoverFixture({ target: false }); t.after(() => noTarget.server.close());
  assert.equal(code(await noTarget.core.recoverSaved(hostId)), 'not-found');
});
test('recoverSaved passes an SSH login failure through and leaves no connection open', async t => {
  const f = await recoverFixture({ denyKey: true }); t.after(() => f.server.close());
  const result = await f.core.recoverSaved(hostId);
  assert.equal(result.ok, false); assert.equal(code(result), 'auth-rejected');
  assert.equal(await until(() => f.server.open === 0), true);
  assert.equal(savedChecksOf(f.core).size, 0); assert.equal(f.server.execs.length, 0);
});
