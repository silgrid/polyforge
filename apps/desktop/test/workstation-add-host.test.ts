// carries: apps/desktop/src/main/index.ts
// addHost (main/index.ts) signs a fresh remote host in through its pinned certificate: a host installed over SSH
// arrives with the certificate the install read on the host, and the first sign-in must run in the partition that
// pins it — an unpinned one rejects the self-signed certificate, so the「保存并打开」step would fail.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseHostCert } from '@polyforge/host';
import { mainFactory } from './main-source.ts';
import { selfSigned } from './self-signed.ts';

const origin = 'https://203.0.113.7:8443';

const { cert } = selfSigned('203.0.113.7');

// Execute addHost without launching Electron: its registered text runs against stubs of the main-process state
// it closes over, each recording what reaches it.
const factory = mainFactory('addHost', 'withSwitch', 'remotesLoaded', 'text', 'parseHostCert', 'networkFailure', 'remotes',
  'draftIssue', 'issueFailure', 'workstationOrigin', 'signInRemote', 'cancelled', 'openRemote', 'statuses', 'announce');

/** addHost over stubs that record the sign-in, the save and the open; `signIn`'s answer can be preset. */
function fixture(signInResult: unknown = { ok: true }) {
  const signIn: unknown[][] = [];
  const added: unknown[] = [];
  const opened: unknown[] = [];
  const addHost = factory(
    (task: () => Promise<unknown>) => task(),
    Promise.resolve(),
    (value: unknown) => typeof value === 'string' ? value : undefined,
    parseHostCert,
    () => ({ ok: false, code: 'invalid', field: 'origin', message: '网络设置不被接受。' }),
    { list: () => [],
      add: async (record: Record<string, unknown>) => { added.push(record); return { ok: true, record: { id: 'r-00000000000000aa', ...record } }; },
      remove: async () => {} },
    () => undefined,
    (issue: unknown) => issue,
    (value: string) => value,
    async (...args: unknown[]) => { signIn.push(args); return signInResult; },
    () => ({ ok: false, code: 'cancelled' }),
    async (record: unknown) => { opened.push(record); return { ok: true }; },
    new Map<string, unknown>(),
    () => {},
  );
  return { addHost, signIn, added, opened };
}

test('a host installed over SSH first signs in through its pinned-certificate partition', async () => {
  const f = fixture();
  const result = await f.addHost({ name: '服务器', origin, key: 'secret key', cert });
  assert.deepEqual(result, { ok: true, id: 'r-00000000000000aa' });
  // The certificate rides the sign-in (so it runs in the pinned partition), the saved record and the open alike.
  assert.deepEqual(f.signIn, [[origin, '服务器', 'secret key', false, undefined, cert]]);
  assert.deepEqual(f.added, [{ name: '服务器', origin, key: 'secret key', cert }]);
  assert.deepEqual(f.opened, [{ id: 'r-00000000000000aa', name: '服务器', origin, key: 'secret key', cert }]);
});

test('an unparsable certificate is refused before anything is signed in or saved', async () => {
  const f = fixture();
  assert.deepEqual(await f.addHost({ name: '服务器', origin, key: 'secret key', cert: 'not a certificate' }),
    { ok: false, code: 'invalid', field: 'origin', message: '网络设置不被接受。' });
  assert.deepEqual(f.signIn, []);
  assert.deepEqual(f.added, []);
});

test('a refused sign-in keeps the host unsaved and unopened', async () => {
  const f = fixture({ ok: false, code: 'key-rejected', message: '不对。' });
  assert.deepEqual(await f.addHost({ name: '服务器', origin, key: 'secret key', cert }),
    { ok: false, code: 'key-rejected', message: '不对。' });
  assert.deepEqual(f.signIn, [[origin, '服务器', 'secret key', false, undefined, cert]]);
  assert.deepEqual(f.added, []);
  assert.deepEqual(f.opened, []);
});
