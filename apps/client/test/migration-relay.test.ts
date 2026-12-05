// carries: apps/client/src/main/migration.ts (the R1 relay), apps/client/src/main/remote-auth.ts (netRequest's maxBody)
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { Migrations, netDownload, RELAY_REQUEST_LIMIT, RELAY_RESPONSE_LIMIT, relayRoute } from '../src/main/migration.ts';
import type { MigrationHost } from '../src/main/migration.ts';
import { AuthNetworkError, authFailure, netRequest } from '../src/main/remote-auth.ts';
import type { AuthRequest } from '../src/main/remote-auth.ts';
import { REFUSED } from '../src/main/remote-install.ts';
import type { WorkstationResult } from '../src/shared/client-app-bridge.ts';
import { WORKSTATION_COPY } from '../src/shared/workstation-copy.ts';

const id = '0123456789abcdef';
type Answer = { status: number; body?: unknown } | AuthNetworkError;
type Sent = { path: string; maxBody: number; method: string; body?: string; credentials: string; timeout: number };

/** A target host B answering each request with the next of `answers`; `signIns` answer its sign-ins in turn. */
function fakeHost(answers: Answer[], signIns: WorkstationResult[] = [{ ok: true }]) {
  const sent: Sent[] = [];
  let signedIn = 0;
  const host: MigrationHost = {
    name: '办公室',
    request(path, maxBody): AuthRequest {
      return async call => {
        sent.push({ path, maxBody, ...call });
        const answer = answers.shift();
        if (!answer) throw new Error(`unexpected request ${call.method} ${path}`);
        if (answer instanceof AuthNetworkError) throw answer;
        return { status: answer.status, body: typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body ?? {}) };
      };
    },
    download: async () => { throw new Error('unexpected download'); },
    async signIn() {
      signedIn += 1;
      return signIns.shift() ?? { ok: true };
    },
  };
  return { host, sent, get signedIn() { return signedIn; } };
}

function core(hosts: Record<string, MigrationHost>, hasLocal = true) {
  return new Migrations({ host: id => hosts[id], hasLocal });
}
const shown = { id: 'r-00000000000000aa', shown: true };
const hidden = { id: 'r-00000000000000bb', shown: false };
const B = 'r-00000000000000cc';
const job = { job: { id, status: 'login' } };
/** authFailure as the relay gives it: the code, the sentence and retry-after, without the add dialog's field. */
function hostFail(...args: Parameters<typeof authFailure>) {
  const { field: _field, ...failure } = authFailure(...args);
  return failure;
}

test('the relay table: every route of A.1 the page may send, with its timeout; anything else is refused', () => {
  const allowed: [string, string, number][] = [
    ['GET', '/api/migrations', 30_000],
    ['POST', '/api/migrations', 30_000],
    ['GET', `/api/migrations/${id}`, 30_000],
    ['DELETE', `/api/migrations/${id}`, 30_000],
    ['POST', `/api/migrations/${id}/login`, 60_000],
    ['GET', `/api/migrations/${id}/containers`, 30_000],
    ['GET', `/api/migrations/${id}/packages?container=abc&path=%2Fworkspace%2Fpf-v02-export-1.tar.gz`, 60_000],
    ['GET', `/api/migrations/${id}/packages`, 60_000],
    ['POST', `/api/migrations/${id}/start`, 30_000],
    ['POST', `/api/migrations/${id}/cancel`, 30_000],
    ['POST', `/api/migrations/${id}/retry`, 30_000],
    ['POST', `/api/migrations/${id}/import`, 30_000],
    // 「把导出工具装进这个容器」: the target host runs it over its ssh to the source.
    ['POST', `/api/migrations/${id}/kit`, 60_000],
  ];
  for (const [method, path, timeout] of allowed) assert.deepEqual(relayRoute(method, path), { timeout }, `${method} ${path}`);
  const refused: [unknown, unknown][] = [
    // Outside /api/migrations, the dev.28 import routes included.
    ['GET', '/api/import-v02/kit'], ['POST', '/api/import-v02/uploads'], ['GET', '/api/workstation'], ['GET', '/api/web-auth'],
    // The kit is binary (saveKit); pumped is the main process's own (the pump).
    ['GET', '/api/migrations/kit'], ['GET', `/api/migrations/${id}/kit`], ['POST', `/api/migrations/${id}/pumped`],
    // Look-alikes and escapes.
    ['GET', '/api/migrationsX'], ['GET', '/api/migrations/'], ['GET', `/api/migrations/${id}/`], ['GET', `/api/migrations/${id.toUpperCase()}`],
    ['GET', `/api/migrations/${id}0`], ['GET', '/api/migrations/../web-auth'], ['GET', `/api/migrations/${id}/../../web-auth`],
    ['GET', `/api/migrations/${id}/packages?path=a b`], ['GET', `/api/migrations/${id}/packages?path=${'a'.repeat(2049)}`],
    ['GET', `//evil.example/api/migrations`], ['GET', `https://evil.example/api/migrations`], ['GET', `/api/migrations#x`],
    // Methods outside the table.
    ['DELETE', '/api/migrations'], ['PUT', '/api/migrations'], ['POST', `/api/migrations/${id}`], ['GET', `/api/migrations/${id}/start`],
    ['POST', `/api/migrations/${id}/containers`], ['get', '/api/migrations'], ['HEAD', '/api/migrations'],
    // Not strings.
    [undefined, '/api/migrations'], ['GET', undefined], ['GET', ['/api/migrations']],
  ];
  for (const [method, path] of refused) assert.equal(relayRoute(method, path), undefined, `${String(method)} ${String(path)}`);
});

test('reads come from any host page, writes only from the shown one; a refusal rejects before anything is sent', async () => {
  const b = fakeHost([{ status: 200, body: { jobs: [] } }, { status: 200, body: job }, { status: 200, body: { ok: true } }]);
  const migrations = core({ [B]: b.host });
  assert.deepEqual(await migrations.relay(hidden, B, { method: 'GET', path: '/api/migrations' }), { ok: true, status: 200, body: { jobs: [] } });
  await assert.rejects(migrations.relay(hidden, B, { method: 'POST', path: '/api/migrations', body: {} }), { message: REFUSED });
  await assert.rejects(migrations.relay(hidden, B, { method: 'DELETE', path: `/api/migrations/${id}` }), { message: REFUSED });
  assert.equal(b.sent.length, 1);
  assert.deepEqual(await migrations.relay(shown, B, { method: 'POST', path: '/api/migrations', body: { workspace: 'w' } }), { ok: true, status: 200, body: job });
  assert.deepEqual(await migrations.relay(shown, B, { method: 'DELETE', path: `/api/migrations/${id}` }), { ok: true, status: 200, body: { ok: true } });
  assert.deepEqual(b.sent.map(({ method, path, body, credentials }) => [method, path, body, credentials]), [
    ['GET', '/api/migrations', undefined, 'include'],
    ['POST', '/api/migrations', '{"workspace":"w"}', 'include'],
    ['DELETE', `/api/migrations/${id}`, undefined, 'include'],
  ]);
});

test('requests outside the table, malformed or too large are refused; a POST body is JSON of at most 64 KiB', async () => {
  const b = fakeHost([{ status: 200, body: job }]);
  const migrations = core({ [B]: b.host });
  const refusals: unknown[] = [
    undefined, null, 'GET /api/migrations', { method: 'GET' }, { method: 'GET', path: '/api/import-v02/kit' },
    { method: 'GET', path: '/api/migrations', body: {} },
    { method: 'DELETE', path: `/api/migrations/${id}`, body: {} },
    { method: 'POST', path: '/api/migrations', body: { pad: 'x'.repeat(RELAY_REQUEST_LIMIT) } },
    { method: 'POST', path: '/api/migrations', body: { pad: '界'.repeat(RELAY_REQUEST_LIMIT / 3) } },
  ];
  for (const request of refusals) await assert.rejects(migrations.relay(shown, B, request), { message: REFUSED }, JSON.stringify(request)?.slice(0, 80));
  assert.equal(b.sent.length, 0);
  // Exactly at the limit passes.
  const pad = 'x'.repeat(RELAY_REQUEST_LIMIT - JSON.stringify({ pad: '' }).length);
  assert.equal((await migrations.relay(shown, B, { method: 'POST', path: '/api/migrations', body: { pad } })).ok, true);
  assert.equal(b.sent[0].body!.length, RELAY_REQUEST_LIMIT);
});

test('B\'s answer comes back as is, read with the 1 MiB limit and the route\'s timeout', async () => {
  const error = { error: '工作空间不存在。', ok: false, code: 'workspace-missing' };
  const b = fakeHost([{ status: 404, body: error }, { status: 200, body: { packages: [] } }, { status: 409, body: { error: 'x', ok: false, code: 'busy' } }]);
  const migrations = core({ [B]: b.host });
  assert.deepEqual(await migrations.relay(shown, B, { method: 'POST', path: '/api/migrations', body: {} }), { ok: true, status: 404, body: error });
  await migrations.relay(hidden, B, { method: 'GET', path: `/api/migrations/${id}/packages?container=c1` });
  await migrations.relay(shown, B, { method: 'POST', path: `/api/migrations/${id}/start`, body: { path: '/p' } });
  assert.deepEqual(b.sent.map(({ maxBody, timeout, path }) => [path, maxBody, timeout]), [
    ['/api/migrations', RELAY_RESPONSE_LIMIT, 30_000],
    [`/api/migrations/${id}/packages?container=c1`, RELAY_RESPONSE_LIMIT, 60_000],
    [`/api/migrations/${id}/start`, RELAY_RESPONSE_LIMIT, 30_000],
  ]);
});

test('a lost host login signs in once with the saved key and sends the request once more', async () => {
  const lost = { status: 401, body: { error: '主机登录已失效，请重新登录。', accepted: false } };
  const again = fakeHost([lost, { status: 200, body: job }]);
  assert.deepEqual(await core({ [B]: again.host }).relay(shown, B, { method: 'POST', path: `/api/migrations/${id}/retry` }),
    { ok: true, status: 200, body: job });
  assert.equal(again.signedIn, 1);
  assert.equal(again.sent.length, 2);
  // Still lost after a successful sign-in: the key no longer opens the host. No third request.
  const twice = fakeHost([lost, lost]);
  assert.deepEqual(await core({ [B]: twice.host }).relay(hidden, B, { method: 'GET', path: '/api/migrations' }), hostFail('key-rejected', '办公室'));
  assert.equal(twice.sent.length, 2);
  assert.equal(twice.signedIn, 1);
  // The sign-in itself fails: its failure, and the request is not sent again.
  const offline = fakeHost([lost], [authFailure('rate-limited', '办公室', 30)]);
  assert.deepEqual(await core({ [B]: offline.host }).relay(hidden, B, { method: 'GET', path: '/api/migrations' }), hostFail('rate-limited', '办公室', 30));
  assert.equal(offline.sent.length, 1);
});

test('a 401 of the route itself (a wrong SSH password) comes back as is: the password is sent once, no sign-in', async () => {
  const wrong = { error: '密码不对。', ok: false, code: 'auth-failed' };
  const b = fakeHost([{ status: 401, body: wrong }]);
  const migrations = core({ [B]: b.host });
  const login = { method: 'password', password: 'one-time secret', confirmHostKey: true };
  assert.deepEqual(await migrations.relay(shown, B, { method: 'POST', path: `/api/migrations/${id}/login`, body: login }),
    { ok: true, status: 401, body: wrong });
  assert.equal(b.sent.length, 1);
  assert.equal(b.signedIn, 0);
  assert.equal(b.sent[0].body, JSON.stringify(login));
});

test('no answer from B maps to the target host\'s failure sentence; a non-JSON answer is no Polyforge host', async () => {
  const cases: [Answer, ReturnType<typeof hostFail>][] = [
    [new AuthNetworkError('timeout'), hostFail('timeout', '办公室')],
    [new AuthNetworkError('unreachable'), hostFail('unreachable', '办公室')],
    [new AuthNetworkError('unreachable', 'Response too large.'), hostFail('unreachable', '办公室')],
    [new AuthNetworkError('tls'), hostFail('tls', '办公室')],
    [new AuthNetworkError('redirect'), hostFail('not-workstation', '办公室')],
    [{ status: 200, body: '<html>proxy</html>' }, hostFail('not-workstation', '办公室')],
  ];
  for (const [answer, expected] of cases) {
    const b = fakeHost([answer]);
    assert.deepEqual(await core({ [B]: b.host }).relay(hidden, B, { method: 'GET', path: '/api/migrations' }), expected);
  }
});

test('a certificate this Mac cannot verify names the saved host\'s way to its CA, as its sign-in does (tlsMessage)', async () => {
  const saved = '无法验证 办公室 的 HTTPS 证书：到 设置 › 主机 › 这台 Mac 保存的主机 › 办公室 › 网络，点「重新取回证书」。';
  const relayed = fakeHost([new AuthNetworkError('tls')]);
  relayed.host.tlsMessage = async () => saved;
  assert.deepEqual(await core({ [B]: relayed.host }).relay(hidden, B, { method: 'GET', path: '/api/migrations' }),
    { ok: false, code: 'tls', message: saved });
  const kit = fakeHost([]);
  kit.host.download = async () => { throw new AuthNetworkError('tls'); };
  kit.host.tlsMessage = async () => saved;
  assert.deepEqual(await core({ [B]: kit.host }).saveKit(shown, B), { ok: false, code: 'tls', message: saved });
  // Only a certificate failure asks for it.
  const offline = fakeHost([new AuthNetworkError('unreachable')]);
  offline.host.tlsMessage = async () => { throw new Error('not a certificate failure'); };
  assert.deepEqual(await core({ [B]: offline.host }).relay(hidden, B, { method: 'GET', path: '/api/migrations' }),
    hostFail('unreachable', '办公室'));
});

test('an unknown host is not found; this Mac\'s host when the app has none', async () => {
  const migrations = core({}, false);
  assert.deepEqual(await migrations.relay(hidden, 'r-0000000000000001', { method: 'GET', path: '/api/migrations' }),
    { ok: false, code: 'not-found', message: WORKSTATION_COPY.fail.notFound });
  assert.deepEqual(await migrations.relay(hidden, 'local', { method: 'GET', path: '/api/migrations' }), { ok: false, code: 'no-local-host' });
  await assert.rejects(migrations.relay(hidden, 42, { method: 'GET', path: '/api/migrations' }), { message: REFUSED });
});

/** Electron's net with one canned response of `size` bytes, in chunks of 64 KiB, with `headers`. */
function fakeNet(size: number, headers: Record<string, string | string[]> = {}) {
  const requests: object[] = [];
  return {
    requests,
    net: {
      request(options: object) {
        requests.push(options);
        const request = Object.assign(new EventEmitter(), {
          setHeader() {}, abort() {},
          end() {
            setImmediate(() => {
              const response = Object.assign(new EventEmitter(), { statusCode: 200, headers });
              request.emit('response', response);
              for (let sent = 0; sent < size; sent += 65_536) response.emit('data', Buffer.alloc(Math.min(65_536, size - sent), 0x61));
              response.emit('end');
            });
          },
        });
        return request;
      },
    },
  };
}

test('netRequest reads up to its maxBody: 64 KiB by default, more when asked', async () => {
  const call = { method: 'GET' as const, credentials: 'include' as const, timeout: 5000 };
  const small = fakeNet(65_536 + 1);
  await assert.rejects(netRequest(small.net as never, {} as never, 'https://b.example')(call), { message: 'Response too large.' });
  const large = fakeNet(RELAY_RESPONSE_LIMIT);
  const answer = await netRequest(large.net as never, {} as never, 'https://b.example', '/api/migrations', undefined, RELAY_RESPONSE_LIMIT)(call);
  assert.equal(answer.body.length, RELAY_RESPONSE_LIMIT);
  const over = fakeNet(RELAY_RESPONSE_LIMIT + 1);
  await assert.rejects(netRequest(over.net as never, {} as never, 'https://b.example', '/api/migrations', undefined, RELAY_RESPONSE_LIMIT)(call),
    { message: 'Response too large.' });
  assert.deepEqual(large.requests[0], {
    method: 'GET', url: 'https://b.example/api/migrations', session: {}, origin: 'https://b.example', credentials: 'include',
    redirect: 'error', cache: 'no-store',
  });
});

test('netRequest passes the host\'s retry-after on; netDownload keeps the bytes and every header, named in lower case', { timeout: 10_000 }, async () => {
  const call = { method: 'GET' as const, credentials: 'include' as const, timeout: 5000 };
  const limited = fakeNet(2, { 'retry-after': ['30', '60'] });
  assert.deepEqual(await netRequest(limited.net as never, {} as never, 'https://b.example')(call), { status: 200, body: 'aa', retryAfter: '30' });
  const plain = fakeNet(2);
  assert.deepEqual(await netRequest(plain.net as never, {} as never, 'https://b.example')(call), { status: 200, body: 'aa' });
  const kit = fakeNet(70_000, { 'X-Kit-Sha256': 'abc', 'set-cookie': ['a=1', 'b=2'] });
  const got = await netDownload(kit.net as never, {} as never, 'https://b.example')('/api/migrations/kit', 70_000, 5000);
  assert.equal(got.status, 200);
  assert.ok(Buffer.isBuffer(got.body));
  assert.equal(got.body.length, 70_000);
  assert.deepEqual(got.headers, { 'x-kit-sha256': 'abc', 'set-cookie': 'a=1' });
  assert.deepEqual(kit.requests[0], {
    method: 'GET', url: 'https://b.example/api/migrations/kit', session: {}, origin: 'https://b.example', credentials: 'include',
    redirect: 'error', cache: 'no-store',
  });
  await assert.rejects(netDownload(fakeNet(70_001).net as never, {} as never, 'https://b.example')('/api/migrations/kit', 70_000, 5000),
    { message: 'Response too large.' });
});
