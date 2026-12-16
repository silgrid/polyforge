// carries: apps/desktop/src/main/index.ts, apps/desktop/src/main/remote-install.ts
// Same-origin/saved-id SSH repairs update the saved row (key, pinned certificate, target) instead of refusing it;
// the host id and name stay and a refusal comes back with its own message.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';
import { bindOpenedHost } from '../src/main/remote-install.ts';
import { fingerprint } from '../src/main/ssh-session.ts';
import { installer, sshServer } from './remote-install-fixture.ts';

const file = new URL('../src/main/index.ts', import.meta.url);
const source = ts.createSourceFile(file.pathname, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
function named(name: string): ts.FunctionDeclaration {
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) return statement;
  }
  throw new Error(`${name} not found in main/index.ts`);
}
const factory = new Function('withSwitch', 'remotesLoaded', 'remotes', 'notFound', 'text', 'parseHostCert', 'networkFailure',
  'keyIssue', 'issueFailure', 'signInRemote', 'cancelled', 'hosts', 'dropHost', 'statuses', 'setStatus', 'announce', 'openRemote',
  `${stripTypeScriptTypes(named('replaceHost').getText(source))}\nreturn replaceHost;`);

const row = { id: 'r-00000000000000aa', name: '办公室', origin: 'https://203.0.113.7:8443', key: 'old-key', cert: 'old-cert' };
function fixture(signIn: unknown = { ok: true }) {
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
    async (record: unknown) => { opens.push(record); return { ok: true }; },
  );
  return { replaceHost, updates, drops, statusCalls, opens, signIns, statuses, announcements: () => announcements };
}

test('a same-host SSH repair updates the row in place, drops the old page when cert/origin changed and opens it', async () => {
  const f = fixture();
  const result = await f.replaceHost({ id: row.id, origin: 'https://203.0.113.8:8443', key: 'new-key', cert: 'new-cert' });
  assert.deepEqual(result, { ok: true, id: row.id });
  assert.deepEqual(f.updates, [[row.id, { origin: 'https://203.0.113.8:8443', key: 'new-key', cert: 'new-cert' }]]);
  assert.equal(f.drops.length, 1);
  assert.deepEqual(f.statusCalls, [[row.id, 'online']]);
  assert.equal(f.announcements(), 1);
  assert.equal((f.opens[0] as { name: string }).name, row.name);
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
    const connected = await core.connect(1, { ...server.target, auth: { method: 'key' }, trust: fingerprint(server.blob), savedHostId: id });
    assert.equal(connected.ok, true, JSON.stringify(connected));
    assert.equal((await core.targets())[id], undefined);
  } finally { await server.close(); }
});

function openBinding(overrides: Partial<Parameters<typeof bindOpenedHost>[0]> = {}) {
  const saved = [{ id: row.id, name: row.name, origin: row.origin }];
  const events: unknown[] = [];
  const target = { host: '203.0.113.7', port: 22, user: 'root' };
  const binding = (extra: Partial<Parameters<typeof bindOpenedHost>[0]> = {}) => bindOpenedHost({
    saved: () => saved, live: () => true, target,
    addHost: async input => { events.push(['add', input]); return { ok: true, id: 'r-new' }; },
    replaceHost: async input => { events.push(['replace', input]); return { ok: true, id: input.id }; },
    saveTarget: async (id, got) => { events.push(['saveTarget', id, got]); },
    origin: row.origin, name: row.name, key: 'new-key', cert: 'new-cert',
    ...overrides, ...extra,
  });
  return { binding, events, target };
}

test('opening a saved host binds its SSH target only after replaceHost succeeds; a new host binds after addHost', async () => {
  const saved = openBinding();
  await saved.binding({ savedId: row.id });
  assert.deepEqual(saved.events, [
    ['replace', { id: row.id, origin: row.origin, key: 'new-key', cert: 'new-cert' }],
    ['saveTarget', row.id, saved.target],
  ]);
  const fresh = openBinding({ saved: () => [], origin: 'https://203.0.113.9:8443', name: '新主机' });
  await fresh.binding();
  assert.deepEqual(fresh.events, [
    ['add', { name: '新主机', origin: 'https://203.0.113.9:8443', key: 'new-key', cert: 'new-cert' }],
    ['saveTarget', 'r-new', fresh.target],
  ]);
});

test('a refused repin leaves the saved row and its SSH target unchanged', async () => {
  const refused = openBinding({ replaceHost: async input => {
    await Promise.resolve(input);
    return { ok: false, code: 'key-rejected', message: '主机密钥不对。' };
  } });
  await assert.rejects(refused.binding({ savedId: row.id }), /主机密钥不对。/);
  assert.deepEqual(refused.events, []);
});
