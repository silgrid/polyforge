// carries: apps/desktop/src/renderer/client-workstations.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nativeSetupSsh } from '../src/renderer/client-workstations.ts';
import type { RemoteInstall } from '../src/shared/client-app-bridge.ts';

/** A bridge that records the login the page wired, and answers every call with the same shaped failure. */
function bridge() {
  const logins: unknown[] = [];
  const remote: RemoteInstall = {
    identity: async () => ({ publicKey: 'synthetic-public-key' }),
    close: async () => {},
    targets: async () => ({}),
    connect: async (input: unknown) => {
      logins.push(input);
      return { ok: false, code: 'unreachable', message: '连不上' };
    },
  } as unknown as RemoteInstall;
  return { logins, remote };
}

test('the page\'s native SSH login keeps the wizard\'s own account and auth, defaulting to root and the app key', async () => {
  const { logins, remote } = bridge();
  const ssh = nativeSetupSsh(remote);
  await ssh.connect({ host: 'box.example', port: 22, attempt: 'a-0000000000000001' });
  await ssh.connect({ host: 'box.example', port: 2222, user: 'installer', attempt: 'a-0000000000000002',
    auth: { method: 'password', password: 'fixture-secret' } });
  // The account the wizard named and the auth it chose reach the bridge as given; only the missing ones default.
  assert.deepEqual(logins, [
    { host: 'box.example', port: 22, attempt: 'a-0000000000000001', user: 'root', auth: { method: 'key' } },
    { host: 'box.example', port: 2222, user: 'installer', attempt: 'a-0000000000000002', auth: { method: 'password', password: 'fixture-secret' } },
  ]);
  assert.deepEqual(await ssh.identity(), { publicKey: 'synthetic-public-key' });
});
