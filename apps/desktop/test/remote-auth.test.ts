// carries: apps/desktop/src/main/remote-auth.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createTlsServer } from 'node:tls';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { AuthNetworkError, authFailure, failureStatus, networkErrorKind, probe, signIn, tlsReachable } from '../src/main/remote-auth.ts';
import type { AuthRequest } from '../src/main/remote-auth.ts';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';

const { fail } = WORKSTATION_COPY;
type Call = Parameters<AuthRequest>[0];
type Answer = { status: number; body?: unknown; retryAfter?: string } | AuthNetworkError;

/** A host that answers each call with the next of `answers` and records the calls. */
function host(...answers: Answer[]) {
  const calls: Call[] = [];
  const request: AuthRequest = async call => {
    calls.push(call);
    const answer = answers.shift();
    if (!answer) throw new Error('unexpected request');
    if (answer instanceof AuthNetworkError) throw answer;
    const body = typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body ?? {});
    return { status: answer.status, body, ...(answer.retryAfter && { retryAfter: answer.retryAfter }) };
  };
  return { calls, request };
}
const signedOut = { status: 200, body: { enabled: true, authenticated: false } };
const signedInAlready = { status: 200, body: { enabled: true, authenticated: true } };
const loggedIn = { status: 200, body: { ok: true } };
const cookie = (present = true) => async () => present;
const sign = (request: AuthRequest, reuse = true, hasCookie = cookie()) => signIn({ request, name: '办公室', key: 'secret key', hasCookie, reuse });

test('signing in: GET with cookies, then POST the key with credentials; a live login is reused only when asked', async () => {
  const fresh = host(signedOut, loggedIn);
  assert.deepEqual(await sign(fresh.request), { ok: true });
  assert.deepEqual(fresh.calls, [
    { method: 'GET', credentials: 'include', timeout: 5000 },
    { method: 'POST', body: JSON.stringify({ password: 'secret key' }), credentials: 'include', timeout: 10_000 },
  ]);
  const reused = host(signedInAlready);
  assert.deepEqual(await sign(reused.request), { ok: true });
  assert.equal(reused.calls.length, 1);
  // A test or a changed key always checks the key, and asks without the old cookie.
  const checked = host(signedInAlready, loggedIn);
  assert.deepEqual(await sign(checked.request, false), { ok: true });
  assert.deepEqual(checked.calls.map(call => [call.method, call.credentials]), [['GET', 'omit'], ['POST', 'include']]);
});

test('each answer of the host maps to the code the page acts on', async () => {
  const cases: [string, Answer[], ReturnType<typeof authFailure>][] = [
    ['wrong key', [signedOut, { status: 401, body: { error: 'Incorrect workstation password.' } }], authFailure('key-rejected', '办公室')],
    ['rate limited', [signedOut, { status: 429, retryAfter: '37' }], { ok: false, code: 'rate-limited', message: fail.rateLimited(37), retryAfter: 37 }],
    ['rate limited without a number', [signedOut, { status: 429, retryAfter: 'soon' }], authFailure('rate-limited', '办公室', 60)],
    ['Host not the installed one', [{ status: 403, body: { error: '请求的 Host 地址不属于此主机。' } }], authFailure('host-mismatch', '办公室')],
    ['POST refused by Host', [signedOut, { status: 403, body: { error: '请求的 Host 地址不属于此主机。' } }], authFailure('host-mismatch', '办公室')],
    ['POST refused by origin', [signedOut, { status: 403, body: { error: '请求来源不被允许。' } }], authFailure('not-workstation', '办公室')],
    ['another site', [{ status: 200, body: '<html>hello</html>' }], authFailure('not-workstation', '办公室')],
    ['JSON of another shape', [{ status: 200, body: { enabled: false } }], authFailure('not-workstation', '办公室')],
    ['no such page', [{ status: 404, body: 'Not found' }], authFailure('not-workstation', '办公室')],
    ['shutting down', [{ status: 503, body: { error: 'shutting down' } }], authFailure('unreachable', '办公室')],
    ['POST not JSON', [signedOut, { status: 200, body: 'ok' }], authFailure('not-workstation', '办公室')],
    ['POST without ok', [signedOut, { status: 200, body: { ok: false } }], authFailure('not-workstation', '办公室')],
    ['certificate', [new AuthNetworkError('tls')], authFailure('tls', '办公室')],
    ['timeout', [new AuthNetworkError('timeout')], authFailure('timeout', '办公室')],
    ['refused', [new AuthNetworkError('unreachable')], authFailure('unreachable', '办公室')],
    ['redirected', [new AuthNetworkError('redirect')], authFailure('not-workstation', '办公室')],
    ['POST timeout', [signedOut, new AuthNetworkError('timeout')], authFailure('timeout', '办公室')],
    ['HTTPS front on the HTTP address', [{ status: 400, body: 'Client sent an HTTP request to an HTTPS server.\n' }],
      { ok: false, code: 'https-required', message: fail.httpsOnly, field: 'origin' }],
    ['another 400', [{ status: 400, body: 'Bad Request' }], authFailure('not-workstation', '办公室')],
  ];
  for (const [label, answers, expected] of cases) {
    const { request } = host(...answers);
    assert.deepEqual(await sign(request), expected, label);
  }
});

test('a 200 that left no login cookie is no login', async () => {
  const { request } = host(signedOut, loggedIn);
  assert.deepEqual(await sign(request, true, cookie(false)), authFailure('not-workstation', '办公室'));
});

test('an HTTPS front on http says https only; the fail copy has no HTTPS-migration sentence', () => {
  assert.deepEqual(Object.keys(fail).sort(), [
    'busy', 'cancelled', 'hostMismatch', 'httpsOnly', 'keyRejected', 'loadFailed', 'loadTimeout', 'notFound',
    'notWorkstation', 'offline', 'rateLimited', 'removeCurrent', 'switchFailed', 'switching', 'timeout', 'tls',
  ].sort());
  assert.equal(fail.httpsOnly, '这个地址是 HTTPS，请改用 https://');
});

test('failures carry the page\'s sentence, the field to fix and the list status', () => {
  assert.deepEqual(authFailure('key-rejected', '办公室'), { ok: false, code: 'key-rejected', message: fail.keyRejected('办公室'), field: 'key' });
  assert.deepEqual(authFailure('unreachable', '办公室'), { ok: false, code: 'unreachable', message: fail.offline('办公室') });
  assert.deepEqual(authFailure('tls', '办公室'), { ok: false, code: 'tls', message: fail.tls('办公室') });
  assert.deepEqual(authFailure('host-mismatch', '办公室'), { ok: false, code: 'host-mismatch', message: fail.hostMismatch, field: 'origin' });
  assert.deepEqual(['unreachable', 'timeout', 'tls', 'host-mismatch', 'key-rejected', 'not-workstation', 'https-required'].map(code => failureStatus(code as never)),
    ['offline', 'offline', 'offline', 'host-mismatch', undefined, undefined, undefined]);
});

test('a TLS failure says only that the certificate is not verified: no internal CA to fetch', () => {
  assert.equal(authFailure('tls', '新主机').message, '无法验证 新主机 的 HTTPS 证书。');
});

test('a probe omits credentials and says online, host-mismatch or offline, keeping why it was offline', async () => {
  const online = host(signedOut);
  assert.deepEqual(await probe(online.request), { status: 'online' });
  assert.deepEqual(online.calls, [{ method: 'GET', credentials: 'omit', timeout: 5000 }]);
  assert.deepEqual(await probe(host({ status: 403, body: {} }).request), { status: 'host-mismatch' });
  assert.deepEqual(await probe(host({ status: 400, body: 'Client sent an HTTP request to an HTTPS server.\n' }).request),
    { status: 'https-required' });
  for (const [answer, code] of [
    [new AuthNetworkError('unreachable'), 'unreachable'],
    [new AuthNetworkError('timeout'), 'timeout'],
    [new AuthNetworkError('tls'), 'tls'],
    [{ status: 200, body: 'not json' }, 'not-workstation'],
    [{ status: 502, body: '' }, 'unreachable'],
    [{ status: 401, body: {} }, 'not-workstation'],
  ] as const) assert.deepEqual(await probe(host(answer).request), { status: 'offline', code });
});

test('Chromium\'s network errors map to the failure kinds', () => {
  for (const [message, kind] of [
    ['net::ERR_CERT_AUTHORITY_INVALID', 'tls'],
    ['net::ERR_CERT_COMMON_NAME_INVALID', 'tls'],
    ['net::ERR_SSL_PROTOCOL_ERROR', 'tls'],
    ['net::ERR_CONNECTION_TIMED_OUT', 'timeout'],
    ['net::ERR_TIMED_OUT', 'timeout'],
    ['net::ERR_CONNECTION_REFUSED', 'unreachable'],
    ['net::ERR_NAME_NOT_RESOLVED', 'unreachable'],
    ['net::ERR_ADDRESS_UNREACHABLE', 'unreachable'],
    ["Attempted to redirect, but redirect policy was 'error'", 'redirect'],
  ] as const) assert.equal(networkErrorKind(message), kind, message);
});

function selfSigned() {
  const dir = mkdtempSync(join(tmpdir(), 'pf-remote-auth-tls-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '2', '-nodes',
      '-keyout', join(dir, 'server.key'), '-out', join(dir, 'server.crt'), '-subj', '/CN=127.0.0.1']);
    return { cert: readFileSync(join(dir, 'server.crt'), 'utf8'), key: readFileSync(join(dir, 'server.key'), 'utf8') };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const listen = <T extends { listen(port: number, host: string, cb: () => void): T; close(cb: () => void): T; address(): unknown }>(server: T) =>
  new Promise<number>(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
const close = (server: { close(cb: () => void): unknown; closeAllConnections?(): void }) =>
  new Promise<void>(resolve => { server.closeAllConnections?.(); server.close(() => resolve()); });

test('an http address that reaches a self-signed TLS server is https-required, not offline', async () => {
  const { cert, key } = selfSigned();
  const tls = createTlsServer({ cert, key }, socket => socket.end());
  const tlsPort = await listen(tls);
  const tlsOrigin = `http://127.0.0.1:${tlsPort}`;
  try {
    assert.equal(await tlsReachable(tlsOrigin), true);
    const request: AuthRequest = Object.assign(async () => { throw new AuthNetworkError('unreachable', 'net::ERR_EMPTY_RESPONSE'); },
      { origin: tlsOrigin, probeTls: () => tlsReachable(tlsOrigin) });
    assert.deepEqual(await signIn({ request, name: '办公室', key: 'k', hasCookie: async () => true, reuse: false }),
      { ok: false, code: 'https-required', message: '这个地址是 HTTPS，请改用 https://', field: 'origin' });
    assert.deepEqual(await probe(request), { status: 'https-required' });
    assert.equal(failureStatus('https-required'), undefined);
  } finally { await close(tls); }

  const plain = createHttpServer((_req, res) => res.end('ok'));
  const plainPort = await listen(plain);
  const plainOrigin = `http://127.0.0.1:${plainPort}`;
  try {
    assert.equal(await tlsReachable(plainOrigin), false);
    const request: AuthRequest = Object.assign(async () => { throw new AuthNetworkError('unreachable', 'net::ERR_EMPTY_RESPONSE'); },
      { origin: plainOrigin, probeTls: () => tlsReachable(plainOrigin) });
    assert.deepEqual(await probe(request), { status: 'offline', code: 'unreachable' });
  } finally { await close(plain); }
});
