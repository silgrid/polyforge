// carries: apps/desktop/src/main/remote-install.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NativeDesktop } from '../src/main/remote-install-native.ts';
import { SshStore } from '../src/main/ssh-identity.ts';
import { code, installer, session, sshServer } from './remote-install-fixture.ts';
const hostId = 'r-0123456789abcdef', version = '0.3.0-rc.5';
const desktop: NativeDesktop = { clientVersion: '0.3.0-rc.5', version: async () => ({ version, minClient: '0.3.0-rc.4' }),
  confirm: async () => true, confirmRequest: async () => true, catalogue: async () => null };
test('update card: the app answers this Mac\'s own page only; another host\'s page gets no SSH login', async t => {
  const asked: string[] = [];
  const prepared = { version, source: { type: 'channel', channel: 'rc' } } as const;
  const server = await sshServer();
  t.after(() => server.close());
  const { core, userData } = installer({ saved: () => [{ id: hostId, name: 'box', origin: 'https://box.example:8443' }], native: desktop,
    localUpdate: async action => { asked.push(action); return { ok: true, prepared }; } });
  await new SshStore(userData).saveTarget(hostId, server.target);
  await session(core, server);
  const { logins } = server;
  for (const action of ['check', 'start', 'poll']) {
    assert.deepEqual(await core.nativeUpdate('local', action), { ok: true, prepared });
    for (const id of [hostId, undefined]) assert.equal(code(await core.nativeUpdate(id, action)), 'not-found');
  }
  assert.deepEqual(asked, ['check', 'start', 'poll']);
  assert.equal(server.logins, logins);
  assert.equal(code(await core.nativeUpdate('local', 'uninstall')), 'not-found');
  // An app without a local host has nothing to answer.
  assert.equal(code(await installer({ native: desktop }).core.nativeUpdate('local', 'check')), 'not-found');
});
