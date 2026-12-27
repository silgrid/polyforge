// carries: apps/desktop/src/main/index.ts, apps/desktop/src/main/remote-install.ts
// Same-origin/saved-id SSH repairs update the saved row (key, pinned certificate, target) instead of refusing it;
// the host id and name stay and a refusal comes back with its own message.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fingerprint } from '../src/main/ssh-session.ts';
import { installer, sshServer } from './remote-install-fixture.ts';
import { mainFactory } from './main-source.ts';

const factory = mainFactory('replaceHost', 'withSwitch', 'remotesLoaded', 'remotes', 'notFound', 'text', 'parseHostCert', 'networkFailure',
  'keyIssue', 'issueFailure', 'signInRemote', 'cancelled', 'hosts', 'dropHost', 'statuses', 'setStatus', 'announce', 'openRemote');

const row = { id: 'r-00000000000000aa', name: '办公室', origin: 'https://203.0.113.7:8443', key: 'old-key', cert: 'old-cert' };
function fixture(signIn: unknown = { ok: true }, opened: unknown = { ok: true }) {
  const record = { ...row };
  const updates: unknown[] = [];
  const drops: unknown[] = [];
  const statusCalls: unknown[] = [];
  const opens: unknown[] = [];
  const signIns: unknown[] = [];
  let announcements = 0;
  const statuses = new Map([['r-00000000000000aa', { status: 'offline' }]]);
  const replaceHost = factory(
    (task: () => Promise<unknown>) => task(),
    Promise.resolve(),
    { get: (id: string) => id === row.id ? { ...record } : undefined,
      update: async (id: string, change: Record<string, unknown>) => { updates.push([id, change]); Object.assign(record, change); return { ok: true, record: { ...record } }; } },
    () => ({ ok: false, code: 'not-found', message: '找不到。' }),
    (value: unknown) => typeof value === 'string' ? value : undefined,
    (cert: string | undefined) => cert === undefined ? undefined : cert === 'bad' ? undefined : { pem: cert, fingerprint256: 'AA:BB' },
    () => ({ ok: false, code: 'invalid', field: 'origin', message: '网络设置不被接受。' }),
    () => undefined,
    (issue: unknown) => ({ ok: false, code: 'invalid', field: 'cert', message: String((issue as { message?: string })?.message ?? issue) }),
    async (...args: unknown[]) => { signIns.push(args); return signIn; },
    () => ({ ok: false, code: 'cancelled', message: '已取消。' }),
    new Map([[row.id, { id: row.id }]]),
    (host: unknown) => { drops.push(host); },
    statuses,
    (...args: unknown[]) => { statusCalls.push(args); },
    () => { announcements += 1; },
    async (record: unknown) => { opens.push(record); return opened; },
  );
  return { replaceHost, updates, drops, statusCalls, opens, signIns, statuses, announcements: () => announcements };
}

test('a same-host SSH repair updates the row in place and opens it without dropping the shown page first', async () => {
  const f = fixture();
  const result = await f.replaceHost({ id: row.id, origin: 'https://203.0.113.8:8443', key: 'new-key', cert: 'new-cert' });
  assert.deepEqual(result, { ok: true, id: row.id });
  assert.deepEqual(f.updates, [[row.id, { origin: 'https://203.0.113.8:8443', key: 'new-key', cert: 'new-cert' }]]);
  // present() replaces an old page only after the new one has loaded; a failed open keeps the shown page.
  assert.equal(f.drops.length, 0);
  assert.deepEqual(f.statusCalls, [[row.id, 'online']]);
  assert.equal(f.announcements(), 1);
  assert.equal((f.opens[0] as { name: string }).name, row.name);
});

test('a failed open after a repin returns the error and keeps the current page', async () => {
  const failed = { ok: false, code: 'load-failed', message: '主机界面加载失败（HTTP 502）。' };
  const f = fixture({ ok: true }, failed);
  assert.deepEqual(await f.replaceHost({ id: row.id, origin: 'https://203.0.113.8:8443', key: 'new-key', cert: 'new-cert' }), failed);
  assert.equal(f.drops.length, 0);
});

test('a refused sign-in passes its own message through and keeps the row', async () => {
  const f = fixture({ ok: false, code: 'key-rejected', message: '主机密钥不对。' });
  const result = await f.replaceHost({ id: row.id, origin: row.origin, key: 'new-key', cert: 'new-cert' });
  assert.deepEqual(result, { ok: false, code: 'key-rejected', message: '主机密钥不对。' });
  assert.deepEqual(f.signIns, [[row.origin, '办公室', 'new-key', false, undefined, 'new-cert']]);
  assert.deepEqual(f.updates, []);
  assert.deepEqual(f.opens, []);
});

test('an unparsable certificate is refused before signing in', async () => {
  const f = fixture();
  const result = await f.replaceHost({ id: row.id, origin: row.origin, key: 'new-key', cert: 'bad' });
  assert.equal((result as { code: string }).code, 'invalid');
  assert.deepEqual(f.updates, []);
});

test('an SSH login alone does not bind a saved host\'s SSH target', async () => {
  const server = await sshServer();
  const id = 'r-00000000000000aa';
  const { core } = installer({ saved: () => [{ id, name: '办公室', origin: 'https://203.0.113.7:8443' }] });
  try {
    const identity = await core.identity();
    mkdirSync(join(server.authorized, '..'), { recursive: true });
    writeFileSync(server.authorized, `${identity.publicKey}\n`);
    const connected = await core.connect(1, { ...server.target, auth: { method: 'key' }, trust: fingerprint(server.blob) });
    assert.equal(connected.ok, true, JSON.stringify(connected));
    assert.equal((await core.targets())[id], undefined);
  } finally { await server.close(); }
});

function updateFixture(signInResult: unknown = { ok: true }) {
  const record = { ...row };
  const updates: unknown[] = [];
  const signIns: unknown[] = [];
  const updateHost = mainFactory('updateHost', 'withSwitch', 'remotes', 'notFound', 'text', 'networkFailure', 'parseHostCert',
    'workstationOrigin', 'keyIssue', 'issueFailure', 'authFailure', 'signInRemote', 'applyProxy', 'hosts', 'currentId',
    'openRemote', 'forget', 'setStatus', 'announce')(
    (task: () => Promise<unknown>) => task(),
    { get: (id: string) => id === row.id ? { ...record } : undefined,
      readKey: async () => 'old-key',
      update: async (id: string, change: Record<string, unknown>) => { updates.push([id, change]); Object.assign(record, change); return { ok: true, record: { ...record } }; } },
    () => ({ ok: false, code: 'not-found', message: '找不到。' }),
    (value: unknown) => typeof value === 'string' ? value : undefined,
    () => ({ ok: false, code: 'invalid', field: 'origin', message: '网络设置不被接受。' }),
    (cert: string | undefined) => cert === undefined ? undefined : cert === 'bad' ? undefined : { pem: cert, fingerprint256: 'AA:BB' },
    (value: string) => value,
    () => undefined,
    (issue: unknown) => ({ ok: false, code: 'invalid', field: 'cert', message: String(issue) }),
    (code: string, name: string) => ({ ok: false, code, message: `auth:${name}` }),
    async (...args: unknown[]) => { signIns.push(args); return signInResult; },
    async () => {},
    new Map(),
    undefined,
    async () => ({ ok: true }),
    () => {},
    () => {},
    () => {},
  );
  return { updateHost, updates, signIns };
}
test('editing a host accepts a verified certificate, signs in pinned with it and saves the pin', async () => {
  const f = updateFixture();
  const result = await f.updateHost(row.id, { origin: 'https://203.0.113.8:8443', cert: 'new-cert' }, undefined);
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(f.signIns, [['https://203.0.113.8:8443', '办公室', 'old-key', false, undefined, 'new-cert']]);
  assert.deepEqual(f.updates, [[row.id, { origin: 'https://203.0.113.8:8443', cert: 'new-cert' }]]);
  // A certificate alone is parsed and saved without another sign-in.
  const pinned = updateFixture();
  assert.deepEqual(await pinned.updateHost(row.id, { cert: 'new-cert' }, undefined), { ok: true });
  assert.deepEqual(pinned.updates, [[row.id, { cert: 'new-cert' }]]);
  assert.deepEqual(pinned.signIns, []);
});
test('an unparsable certificate on edit is refused and a TLS failure keeps the server certificate', async () => {
  const bad = updateFixture();
  assert.deepEqual(await bad.updateHost(row.id, { origin: 'https://203.0.113.8:8443', cert: 'bad' }, undefined),
    { ok: false, code: 'invalid', field: 'origin', message: '网络设置不被接受。' });
  assert.deepEqual(bad.signIns, []);
  assert.deepEqual(bad.updates, []);
  const tls = { ok: false, code: 'tls', message: '无法验证 办公室 的 HTTPS 证书。',
    certificate: { pem: 'PEM', fingerprint256: 'AA:BB' } };
  const refused = updateFixture(tls);
  assert.deepEqual(await refused.updateHost(row.id, { origin: 'https://203.0.113.8:8443' }, undefined), tls);
  // The first attempt unpinned uses the saved pin; the launcher retries with the verified certificate.
  assert.deepEqual(refused.signIns, [['https://203.0.113.8:8443', '办公室', 'old-key', false, undefined, 'old-cert']]);
  assert.deepEqual(refused.updates, []);
});
