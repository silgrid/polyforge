// carries: apps/client/src/main/remote-auth.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AuthNetworkError, authFailure, failureStatus, networkErrorKind, probe, signIn, tlsMessage } from '../src/main/remote-auth.ts';
import type { AuthRequest } from '../src/main/remote-auth.ts';
import { WORKSTATION_COPY } from '../src/shared/workstation-copy.ts';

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
    // A saved HTTP address whose port the installer gave to the HTTPS front (dev.31): connect over SSH once.
    ['HTTPS front on the HTTP address', [{ status: 400, body: 'Client sent an HTTP request to an HTTPS server.\n' }],
      { ok: false, code: 'not-workstation', message: fail.movedToHttps('办公室') }],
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

test('a host moved to HTTPS says how to follow it: the add dialog\'s SSH login, 直接连接, no reinstall', () => {
  assert.equal(fail.movedToHttps('办公室'),
    '办公室 已改用 HTTPS（远程主机升级镜像后只走 HTTPS）：用「添加远程主机 › 新建 Docker 主机」登录这台服务器，在已有主机里选「直接连接」，会经 SSH 取回证书并改好保存的地址（不重装）。');
});

test('failures carry the page\'s sentence, the field to fix and the list status', () => {
  assert.deepEqual(authFailure('key-rejected', '办公室'), { ok: false, code: 'key-rejected', message: fail.keyRejected('办公室'), field: 'key' });
  assert.deepEqual(authFailure('unreachable', '办公室'), { ok: false, code: 'unreachable', message: fail.offline('办公室') });
  assert.deepEqual(authFailure('tls', '办公室'), { ok: false, code: 'tls', message: fail.tls('办公室') });
  assert.deepEqual(authFailure('host-mismatch', '办公室'), { ok: false, code: 'host-mismatch', message: fail.hostMismatch, field: 'origin' });
  assert.deepEqual(['unreachable', 'timeout', 'tls', 'host-mismatch', 'key-rejected', 'not-workstation'].map(code => failureStatus(code as never)),
    ['offline', 'offline', 'offline', 'host-mismatch', undefined, undefined]);
});

test('a TLS failure names a way to a CA only the host\'s page trusts: 重新取回证书 over a saved SSH target, else the SSH login', () => {
  const saved = [{ id: 'r-00000000000000a1', name: 'gcp-dev', origin: 'https://gcp-dev.test' },
    { id: 'r-00000000000000b2', name: '办公室', origin: 'https://office.test' }];
  const targets = { 'r-00000000000000a1': { host: 'gcp-dev.test', port: 22, user: 'root' } };
  assert.equal(tlsMessage('gcp-dev', 'https://gcp-dev.test', saved, targets),
    '无法验证 gcp-dev 的 HTTPS 证书：到 设置 › 主机 › 这台 Mac 保存的主机 › gcp-dev › 网络，点「重新取回证书」。');
  // Saved by hand: the add dialog's form takes no saved name or address, so the saved host goes first.
  assert.equal(tlsMessage('办公室', 'https://office.test', saved, targets),
    '无法验证 办公室 的 HTTPS 证书：在这台 Mac 的系统中信任它的证书；或在 设置 › 主机 › 这台 Mac 保存的主机 移除「办公室」，' +
    '再用「添加远程主机 › 新建 Docker 主机」登录这台服务器，在已有主机里选「直接连接」，会经 SSH 取回证书（不重装）。');
  // An address no saved host has (an add, or a saved host's new address), and every failure that knows no saved host.
  const unsaved = '无法验证 新主机 的 HTTPS 证书：用「添加远程主机 › 新建 Docker 主机」登录这台服务器，在已有主机里选「直接连接」，' +
    '会经 SSH 取回证书（不重装）；或在这台 Mac 的系统中信任它的证书。';
  assert.equal(tlsMessage('新主机', 'https://gcp-dev.test:8443', saved, targets), unsaved);
  assert.equal(authFailure('tls', '新主机').message, unsaved);
});

test('a probe omits credentials and says online, host-mismatch or offline', async () => {
  const online = host(signedOut);
  assert.equal(await probe(online.request), 'online');
  assert.deepEqual(online.calls, [{ method: 'GET', credentials: 'omit', timeout: 5000 }]);
  assert.equal(await probe(host({ status: 403, body: {} }).request), 'host-mismatch');
  assert.equal(await probe(host({ status: 400, body: 'Client sent an HTTP request to an HTTPS server.\n' }).request), 'offline');
  for (const answer of [new AuthNetworkError('unreachable'), new AuthNetworkError('timeout'), new AuthNetworkError('tls'),
    { status: 200, body: 'not json' }, { status: 502, body: '' }, { status: 401, body: {} }]) {
    assert.equal(await probe(host(answer).request), 'offline');
  }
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
