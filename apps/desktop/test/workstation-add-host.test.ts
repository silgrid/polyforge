// carries: apps/desktop/src/main/index.ts
// addHost (main/index.ts) signs a fresh remote host in through its pinned certificate: a host installed over SSH
// arrives with the certificate the install read on the host, and the first sign-in must run in the partition that
// pins it — an unpinned one rejects the self-signed certificate, so the「保存并打开」step would fail.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';
import { parseHostCert } from '@polyforge/host';

const origin = 'https://203.0.113.7:8443';

/** A self-signed certificate, as openssl makes it in a temporary directory; the pair an SSH install pins. */
function signed(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pf-add-host-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '2', '-nodes',
      '-keyout', join(dir, 'server.key'), '-out', join(dir, 'server.crt'), '-subj', '/CN=203.0.113.7']);
    return readFileSync(join(dir, 'server.crt'), 'utf8');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const cert = signed();

// Execute addHost without launching Electron: its registered text runs against stubs of the main-process state
// it closes over, each recording what reaches it.
const file = new URL('../src/main/index.ts', import.meta.url);
const source = ts.createSourceFile(file.pathname, readFileSync(file, 'utf-8'), ts.ScriptTarget.Latest, true);
function addHostFunction(): ts.FunctionDeclaration {
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === 'addHost') return statement;
  }
  throw new Error('addHost not found in main/index.ts');
}
const factory = new Function('withSwitch', 'remotesLoaded', 'text', 'parseHostCert', 'networkFailure', 'remotes',
  'draftIssue', 'issueFailure', 'workstationOrigin', 'signInRemote', 'cancelled', 'openRemote', 'statuses', 'announce',
  `${stripTypeScriptTypes(addHostFunction().getText(source))}\nreturn addHost;`);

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
