// carries: apps/desktop/src/main/local-auth.ts, apps/desktop/src/main/index.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import ts from 'typescript';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import { signInLocalHost } from '../src/main/local-auth.ts';
import type { LocalCookieSession } from '../src/main/local-auth.ts';
import { LOCAL_ORIGIN } from '../src/shared/local-workstation-bridge.ts';

test('the local host signs in with the current host key each time and rewrites the cookie', async () => {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const { password } = JSON.parse(body) as { password: string };
      seen.push(password);
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': `pi_web_session=token-${password}; Path=/; HttpOnly` });
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>(resolve => server.listen(Number(new URL(LOCAL_ORIGIN).port), '127.0.0.1', resolve));
  try {
    let reads = 0;
    const keys = ['keyA', 'keyB'];
    const cookies: unknown[] = [];
    const calls: string[] = [];
    const session = {
      setProxy: async (config: { mode: string }) => { calls.push(`proxy:${config.mode}`); },
      cookies: { set: async (cookie: unknown) => { cookies.push(cookie); } },
    };
    const hooks = { running: () => true, hostKey: async () => keys[reads++]!, session: () => session as unknown as LocalCookieSession };
    assert.deepEqual(await signInLocalHost(hooks), { ok: true });
    assert.deepEqual(await signInLocalHost(hooks), { ok: true });
    assert.equal(reads, 2);
    assert.deepEqual(seen, ['keyA', 'keyB']);
    assert.deepEqual(cookies, [
      { url: LOCAL_ORIGIN, name: 'pi_web_session', value: 'token-keyA', path: '/', httpOnly: true, sameSite: 'strict' },
      { url: LOCAL_ORIGIN, name: 'pi_web_session', value: 'token-keyB', path: '/', httpOnly: true, sameSite: 'strict' },
    ]);
    assert.deepEqual(calls, ['proxy:direct', 'proxy:direct']);
    assert.deepEqual(await signInLocalHost({ ...hooks, running: () => false }),
      { ok: false, code: 'not-found', message: WORKSTATION_COPY.localHost.notRunning });
    assert.deepEqual(await signInLocalHost({ ...hooks, hostKey: async () => { throw new Error('gone'); } }),
      { ok: false, code: 'busy', message: WORKSTATION_COPY.localHost.notReady });
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  // Nobody listens at the host's address: it did not start, which waiting does not mend.
  assert.deepEqual(await signInLocalHost({ running: () => true, hostKey: async () => 'key', session: () => { throw new Error('unused'); } }),
    { ok: false, code: 'unreachable', message: WORKSTATION_COPY.localHost.notStarted });
});

const file = new URL('../src/main/index.ts', import.meta.url);
const source = ts.createSourceFile(file.pathname, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
function named(name: string): ts.FunctionDeclaration {
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) return statement;
  }
  throw new Error(`${name} not found in main/index.ts`);
}
const factory = new Function('remotes', 'notFound', 'darwinLocal', 'signInLocalHost', 'WORKSTATION_COPY', 'allHosts',
  'LOCAL_ID', 'authFailure', 'signInRemote', 'noteResult',
  `${stripTypeScriptTypes(named('signInAgain').getText(source))}\nreturn signInAgain;`);

function mainFixture(running = true) {
  const calls: string[] = [];
  const reloads: number[] = [];
  const host = {
    id: 'local', origin: LOCAL_ORIGIN,
    contents: { isDestroyed: () => false, reloadIgnoringCache: () => { reloads.push(1); } },
  };
  const signInAgain = factory(
    { get: () => { calls.push('remotes.get'); return undefined; } },
    () => ({ ok: false, code: 'not-found', message: '找不到这个主机，它可能已被移除。' }),
    running ? { running: true, hostKey: async () => { calls.push('hostKey'); return 'key'; } }
      : { running: false, hostKey: async () => { calls.push('hostKey'); return 'key'; } },
    async (hooks: { running(): boolean; hostKey(): Promise<string>; session(): unknown }) => {
      calls.push(`signInLocal:${hooks.running()}`);
      await hooks.hostKey();
      hooks.session();
      return { ok: true };
    },
    WORKSTATION_COPY,
    () => [host],
    'local',
    () => { calls.push('authFailure'); return { ok: false, code: 'invalid', field: 'key', message: '' }; },
    async () => { calls.push('signInRemote'); return { ok: true }; },
    () => { calls.push('noteResult'); },
  );
  return { host, calls, reloads, signInAgain };
}

test('local re-login goes through the local host sign-in and never looks up a saved row', async () => {
  const f = mainFixture();
  assert.deepEqual(await f.signInAgain(f.host, { reload: false }), { ok: true });
  assert.deepEqual(f.calls, ['signInLocal:true', 'hostKey']);
  assert.deepEqual(f.reloads, []);
  assert.deepEqual(await f.signInAgain(f.host, {}), { ok: true });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.deepEqual(f.reloads, [1]);
  const stopped = mainFixture(false);
  assert.deepEqual(await stopped.signInAgain(stopped.host, { reload: false }),
    { ok: false, code: 'not-found', message: WORKSTATION_COPY.localHost.notRunning });
  assert.deepEqual(stopped.calls, []);
});

test('opening a local host that did not start answers with the station log\'s end', async () => {
  for (const [signedIn, log, expected] of [
    [{ ok: false, code: 'unreachable', message: 'x' }, 'pf daemon: refused', { ok: false, code: 'unreachable', message: 'x', log: 'pf daemon: refused' }],
    [{ ok: false, code: 'unreachable', message: 'x' }, '', { ok: false, code: 'unreachable', message: 'x' }],
    [{ ok: false, code: 'busy', message: 'y' }, 'pf daemon: refused', { ok: false, code: 'busy', message: 'y' }],
  ] as const) {
    const dropped: unknown[] = [];
    const host = { contents: { session: {} } };
    const open = new Function('darwinLocal', 'switching', 'quitting', 'hosts', 'LOCAL_ID', 'LOCAL_ORIGIN', 'createHostView', 'signInLocalHost',
      'dropHost', 'stationLogExcerpt', 'darwinPaths', `${stripTypeScriptTypes(named('openNativeLocal').getText(source))}\nreturn openNativeLocal;`)(
      { running: true }, false, false, new Map(), 'local', LOCAL_ORIGIN, () => host, async () => signedIn, (view: unknown) => { dropped.push(view); }, () => log, {});
    assert.deepEqual(await open(), expected);
    assert.deepEqual(dropped, [host]);
  }
});
