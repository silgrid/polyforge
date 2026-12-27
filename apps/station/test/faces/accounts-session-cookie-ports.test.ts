// carries: packages/identity/src/auth.ts apps/station/src/station.ts packages/identity/src/devices.ts
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { readConfig } from '@polyforge/settings/service';
import { jsonApi, serve } from './http-station.ts';

// Several hosts on one server : a browser keeps cookies by host name, not port, so a login at an origin with an
// explicit port also goes under pi_web_session_<port>, read first; native clients keep pi_web_session alone, as before
// (apps/desktop/test/host-cookie-ports.spec.ts shows it in a real browser, two host services at one address).

const password = 'cookie-ports-fixture';
const day = 24 * 3600_000;
const browser = { 'sec-fetch-site': 'same-origin' };

async function station(t: TestContext, origin: string) {
  const root = await mkdtemp(join(tmpdir(), 'pf-cookie-ports-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'work'));
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_STATE: join(root, 'state'),
    PF_STATION_WORKSPACE: join(root, 'work'), PF_STATION_PF: join(root, 'absent-pf') });
  const send = jsonApi((await serve(t, config)).port, new URL(origin).host);
  return (method: string, path: string, headers: Record<string, string> = {}, body?: unknown) =>
    send(method, path, { ...(method !== 'GET' && headers['sec-fetch-site'] && { origin }), ...headers }, body);
}
const pair = (cookie: string) => cookie.split(';', 1)[0];
const value = (cookie: string) => pair(cookie).split('=')[1];

test('a native login (no Fetch Metadata) at an explicit port gets one pi_web_session, byte for byte as before', { timeout: 30_000 }, async t => {
  const send = await station(t, 'http://127.0.0.1:30143');
  const login = await send('POST', '/api/web-auth', {}, { password });
  assert.equal(login.status, 200);
  // The Mac app's local-auth.ts takes exactly this one header.
  assert.equal(login.cookies.length, 1);
  assert.match(login.cookies[0], /^pi_web_session=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=43200$/);
  assert.equal((await send('GET', '/api/web-auth', { cookie: pair(login.cookies[0]) })).body.authenticated, true);
});

test('a browser login at an explicit port goes under pi_web_session and pi_web_session_<port>; at a default port under pi_web_session only', { timeout: 30_000 }, async t => {
  const send = await station(t, 'http://127.0.0.1:30281');
  const login = await send('POST', '/api/web-auth', browser, { password });
  assert.equal(login.status, 200);
  assert.deepEqual(login.cookies.map(cookie => pair(cookie).split('=')[0]), ['pi_web_session', 'pi_web_session_30281']);
  assert.equal(value(login.cookies[0]), value(login.cookies[1]));
  assert.match(login.cookies[1], /; HttpOnly; SameSite=Strict; Path=\/; Max-Age=43200$/);
  const secure = await station(t, 'https://office.example.com');
  const plain = await secure('POST', '/api/web-auth', browser, { password });
  assert.equal(plain.cookies.length, 1);
  assert.match(plain.cookies[0], /^pi_web_session=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=43200; Secure$/);
});

test('the port\'s cookie is read first: another host\'s pi_web_session at the same address does not sign this one out', { timeout: 30_000 }, async t => {
  const send = await station(t, 'http://127.0.0.1:30282');
  const token = value((await send('POST', '/api/web-auth', browser, { password })).cookies[1]);
  const other = 'A'.repeat(43);
  const both = `pi_web_session=${other}; pi_web_session_30283=${other}; pi_web_session_30282=${token}`;
  assert.equal((await send('GET', '/api/web-auth', { cookie: both })).body.authenticated, true);
  assert.equal((await send('GET', '/api/sessions', { cookie: both })).status, 200);
  // Another port's cookie is never this host's login.
  assert.equal((await send('GET', '/api/web-auth', { cookie: `pi_web_session_30283=${token}` })).body.authenticated, false);
  // pi_web_session alone still signs in (an older login, a native client's).
  assert.equal((await send('GET', '/api/web-auth', { cookie: `pi_web_session=${token}` })).body.authenticated, true);
});

test('a browser\'s login under pi_web_session alone is set again under both names as its page opens, for the time it has left', { timeout: 30_000 }, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 5) });
  const send = await station(t, 'http://127.0.0.1:30284');
  const login = await send('POST', '/api/web-auth', {}, { password });
  const old = pair(login.cookies[0]);
  t.mock.timers.tick(2 * 3600_000);
  // A native client's check changes nothing.
  assert.deepEqual((await send('GET', '/api/web-auth', { cookie: old })).cookies, []);
  const opened = await send('GET', '/api/web-auth', { ...browser, cookie: old });
  assert.equal(opened.body.authenticated, true);
  assert.deepEqual(opened.cookies, [`${old}; HttpOnly; SameSite=Strict; Path=/; Max-Age=36000`,
    `pi_web_session_30284=${value(old)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=36000`]);
  // Once the port's cookie came back with it, nothing more is set.
  assert.deepEqual((await send('GET', '/api/web-auth', { ...browser, cookie: `${old}; pi_web_session_30284=${value(old)}` })).cookies, []);
  // No login, nothing to adopt.
  assert.deepEqual((await send('GET', '/api/web-auth', { ...browser, cookie: `pi_web_session=${'B'.repeat(43)}` })).cookies, []);
});

test('a phone browser\'s 30-day web device session renews under both names; one paired before dev.31 keeps its device and expiry', { timeout: 30_000 }, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 5) });
  const send = await station(t, 'http://127.0.0.1:30285');
  const host = pair((await send('POST', '/api/web-auth', {}, { password })).cookies[0]);
  const ticketUrl = (await send('POST', '/api/devices/pairing', { cookie: host }, {})).body.url as string;
  const ticket = /#v1\.([A-Za-z0-9_-]{43})$/.exec(ticketUrl)![1];
  // Claimed the old way: pi_web_session, 30 days.
  const claimed = await send('POST', '/api/devices/claim', {}, { ticket, name: 'iPhone · Safari', platform: 'web' });
  assert.equal(claimed.cookies.length, 1);
  const old = pair(claimed.cookies[0]);
  t.mock.timers.tick(day / 2);
  const kept = await send('GET', '/api/web-auth', { ...browser, cookie: old });
  assert.deepEqual(kept.body.device, { id: claimed.body.deviceId, name: 'iPhone · Safari' });
  assert.deepEqual(kept.cookies.map(cookie => cookie.split('; ').at(-1)), ['Max-Age=2548800', 'Max-Age=2548800']);
  assert.equal(pair(kept.cookies[1]), `pi_web_session_30285=${value(old)}`);
  // The daily renewal sets both names for 30 days again.
  t.mock.timers.tick(day);
  const renewed = await send('GET', '/api/web-auth', { ...browser, cookie: `pi_web_session_30285=${value(old)}` });
  assert.deepEqual(renewed.cookies, [`${old}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`,
    `pi_web_session_30285=${value(old)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`]);
});

test('signing out clears the port\'s cookie, and pi_web_session only when it held this login', { timeout: 30_000 }, async t => {
  const send = await station(t, 'http://127.0.0.1:30286');
  const cleared = (name: string) => `${name}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
  const token = value((await send('POST', '/api/web-auth', browser, { password })).cookies[1]);
  const other = 'C'.repeat(43);
  const out = await send('DELETE', '/api/web-auth', { ...browser, cookie: `pi_web_session=${other}; pi_web_session_30286=${token}` });
  assert.deepEqual(out.cookies, [cleared('pi_web_session_30286')]);
  assert.equal((await send('GET', '/api/web-auth', { cookie: `pi_web_session_30286=${token}` })).body.authenticated, false);
  const again = value((await send('POST', '/api/web-auth', browser, { password })).cookies[0]);
  const both = await send('DELETE', '/api/web-auth', { ...browser, cookie: `pi_web_session=${again}; pi_web_session_30286=${again}` });
  assert.deepEqual(both.cookies, [cleared('pi_web_session'), cleared('pi_web_session_30286')]);
  // A native client signing out clears pi_web_session as before.
  const native = pair((await send('POST', '/api/web-auth', {}, { password })).cookies[0]);
  assert.deepEqual((await send('DELETE', '/api/web-auth', { cookie: native })).cookies, [cleared('pi_web_session')]);
});
