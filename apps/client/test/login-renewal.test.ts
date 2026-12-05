import assert from 'node:assert/strict';
import test from 'node:test';
import { PiWeb } from '../src/shared/pi-web.ts';
import { Workstation } from '../src/shared/workstation.ts';
import { loginRenewal, renewalText } from '../src/renderer/host-login.ts';

// A lost login (the session cookie expired, the host key rotated) on a request of the page: the station answers 401 from
// its login check before any route runs (station.ts), a write's with `accepted: false`. The client renews the login once
// and sends the same request again; anything else stays the error it was.
const origin = 'https://work.example';
const lost = (write: boolean) => Response.json(write ? { error: '主机登录已失效，请重新登录。', accepted: false, ok: false, outcome: 'refused' }
  : { error: '主机登录已失效，请重新登录。', accepted: false }, { status: 401 });

/** A host whose login is gone until `relogin` runs; `served` counts the requests a route handled (not the 401s). */
function expiringHost(handle: (url: URL, init: RequestInit) => Response) {
  let signedIn = false;
  const served: string[] = [];
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (!signedIn) return lost(init.method !== 'GET');
    served.push(`${init.method} ${url.pathname}`);
    return handle(url, init);
  };
  let renewals = 0;
  const relogin = async () => { renewals++; signedIn = true; };
  return { fetchImpl, relogin, served, renewals: () => renewals, expire: () => { signedIn = false; } };
}

test('a read that meets a lost login renews it once and is read again', async () => {
  const host = expiringHost(() => Response.json({ pfPresent: true, cards: [] }));
  const api = new PiWeb(origin, 'browser', host.fetchImpl, host.relogin);
  assert.deepEqual(await api.jobs(), { jobs: [] });
  assert.equal(host.renewals(), 1);
  assert.deepEqual(host.served, ['GET /api/polyforge/cards']);
});

test('a write the host refused at its login check is sent again once after the renewal, and applied once', async () => {
  const ack = { kind: 'reply', at: '2026-11-10T10:00:01Z', askAt: 'q1', step: 'build', delivered: true };
  const host = expiringHost(() => Response.json({ ok: true, ack }));
  const api = new PiWeb(origin, 'browser', host.fetchImpl, host.relogin);
  assert.equal((await api.jobAnswer('wi_A1', 'lab', '答复')).kind, 'ack');
  assert.equal(host.renewals(), 1);
  assert.deepEqual(host.served, ['POST /api/polyforge/answer']);
});

test('a 401 that does not say the host did nothing, the login request itself, and a second 401 are not sent again', async () => {
  let renewals = 0;
  const relogin = async () => { renewals++; };
  const sent: string[] = [];
  const answer = (response: () => Response): typeof fetch => async (input, init = {}) => {
    sent.push(`${init.method} ${new URL(String(input)).pathname}`);
    return response();
  };
  // A write's 401 without `accepted: false`: whether the host acted is not known, so it is never repeated.
  const bare = new PiWeb(origin, 'browser', answer(() => Response.json({ error: 'nope' }, { status: 401 })), relogin);
  await assert.rejects(bare.jobAnswer('wi_A1', 'lab', '答复'), { status: 401 });
  assert.deepEqual([renewals, sent], [0, ['POST /api/polyforge/answer']]);
  // A wrong key on /api/web-auth is the answer, not a lost login.
  sent.length = 0;
  await assert.rejects(bare.authenticate({ address: origin, auth: 'cookie', password: 'wrong' }), { status: 401 });
  assert.deepEqual([renewals, sent], [0, ['POST /api/web-auth']]);
  // The host still refuses after the renewal: one renewal, one repeat, then the login's error.
  sent.length = 0;
  const stuck = new PiWeb(origin, 'browser', answer(() => lost(false)), relogin);
  await assert.rejects(stuck.jobs(), { status: 401 });
  assert.deepEqual([renewals, sent], [1, ['GET /api/polyforge/cards', 'GET /api/polyforge/cards']]);
});

test('a renewal that fails leaves the request with the renewal\'s reason as its lost login', async () => {
  const host = expiringHost(() => Response.json({}));
  const api = new PiWeb(origin, 'browser', host.fetchImpl, async () => { throw new Error('办公室 拒绝了密钥，请更新密钥。'); });
  await assert.rejects(api.tasks(), { status: 401, message: '办公室 拒绝了密钥，请更新密钥。' });
  assert.deepEqual(host.served, []);
});

test('the event stream opens again after the renewal', async () => {
  const host = expiringHost(() => new Response('data: {"type":"stream","id":"s1"}\n\n', { headers: { 'content-type': 'text/event-stream' } }));
  const api = new PiWeb(origin, 'browser', host.fetchImpl, host.relogin);
  const body = await api.openStream(new AbortController().signal);
  assert.match(await new Response(body).text(), /"stream"/);
  assert.deepEqual([host.renewals(), host.served], [1, ['GET /api/stream']]);
});

test('a work item answer whose login cannot be renewed is refused with the reason, never unknown, and never sent twice', async t => {
  const snapshot = { wi: 'wi_A1', slug: 'work', workflowStatus: 'running', currentStep: 'build',
    steps: [{ name: 'build', status: 'in_progress' }], pendingQuestion: { id: 'q1', question: '选哪一个？', step: 'build', askedAt: 'q1' } };
  let signedIn = true;
  // The login expires between the preflight and the answer.
  let expireAtAnswer = true;
  const answers: string[] = [];
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const { pathname } = new URL(String(input));
    if (pathname === '/api/web-auth') return Response.json({ enabled: true, authenticated: signedIn });
    if (pathname === '/api/polyforge/answer' && expireAtAnswer) { expireAtAnswer = false; signedIn = false; }
    if (!signedIn) return lost(init.method !== 'GET');
    if (pathname === '/api/sessions') return Response.json({ sessions: [] });
    if (pathname === '/api/harnesses') return Response.json({ harnesses: [] });
    if (pathname === '/api/polyforge/cards') return Response.json({ pfPresent: true, cards: [{ job: { wi: 'wi_A1', slug: 'work', profile: 'lab', status: 'needs_input' }, currentStep: 'build' }] });
    if (pathname === '/api/polyforge/watch') return Response.json({ status: snapshot });
    if (pathname === '/api/polyforge/answer') { answers.push(String(init.body)); return Response.json({ ok: true, ack: { kind: 'reply', at: '2026-11-10T10:00:01Z', askAt: 'q1', step: 'build', delivered: true } }); }
    throw new Error(`unexpected ${pathname}`);
  };
  let renew = async (): Promise<void> => { throw new Error(renewalText.declined); };
  const ws = new Workstation(address => new PiWeb(address, 'browser', fetchImpl, () => renew()), () => undefined);
  t.after(() => ws.close());
  const reply = await ws.call('connect', { address: origin, auth: 'none', password: '' });
  assert.ok(reply.ok);
  const key = (reply.value as { key: string }).key;
  const submit = () => ws.call('jobAnswer', { key, wi: 'wi_A1', profile: 'lab', text: '答复',
    expected: { id: 'q1', question: '选哪一个？', step: 'build', askedAt: 'q1' } });
  assert.deepEqual(await submit(), { ok: true, value: { kind: 'refused', message: renewalText.declined } });
  assert.deepEqual(answers, []);
  // The next try meets the expiry at the answer again; this time the renewal succeeds and the answer goes through once.
  signedIn = true;
  expireAtAnswer = true;
  let renewals = 0;
  renew = async () => { renewals++; signedIn = true; };
  assert.equal(((await submit()) as { value: { kind: string } }).value.kind, 'ack');
  assert.deepEqual([renewals, answers.length], [1, 1]);
});

// ---- The page's one renewal (renderer/host-login.ts) ----

type Bridge = { workstations: { signInAgain?: (options?: { reload: false }) => Promise<unknown> } };
const macApp = (result: () => unknown) => {
  const calls: unknown[] = [];
  const bridge: Bridge = { workstations: { signInAgain: async options => { calls.push(options); await Promise.resolve(); return result(); } } };
  return { bridge, calls };
};
const noSignIn = async () => { throw new Error('a Mac app never asks for the key'); };

test('in the Mac app every lost login at once is one sign-in with the saved key, without reloading the page', async () => {
  const app = macApp(() => ({ ok: true }));
  const renewal = loginRenewal({ app: () => app.bridge, signIn: noSignIn, now: () => 0 });
  await Promise.all([renewal.renew(), renewal.renew(), renewal.renew()]);
  assert.deepEqual(app.calls, [{ reload: false }]);
  assert.equal(renewal.snapshot().prompt, undefined);
});

test('a key the host refuses (rotated) is said clearly, and the app is not asked again for a minute', async () => {
  let now = 0;
  const app = macApp(() => ({ ok: false, code: 'key-rejected', field: 'key', message: '办公室 Linux 拒绝了密钥，请更新密钥。' }));
  const renewal = loginRenewal({ app: () => app.bridge, signIn: noSignIn, now: () => now });
  const failed = { message: renewalText.macFailed('办公室 Linux 拒绝了密钥，请更新密钥。') };
  await assert.rejects(renewal.renew(), failed);
  now = 59_000;
  await assert.rejects(renewal.renew(), failed);
  assert.equal(app.calls.length, 1);
  now = 61_000;
  await assert.rejects(renewal.renew(), failed);
  assert.equal(app.calls.length, 2);
});

test('a browser without the key asks for it once: every waiting request goes on after one sign-in, a wrong key asks again', async () => {
  const keys: string[] = [];
  const renewal = loginRenewal({ app: () => undefined, now: () => 0, signIn: async key => {
    keys.push(key);
    if (key !== 'right') throw Object.assign(new Error('主机认证失败或已过期，请重新连接。'), { status: 401 });
  } });
  let changes = 0;
  renewal.subscribe(() => changes++);
  const waiting = [renewal.renew(), renewal.renew()];
  assert.deepEqual(renewal.snapshot().prompt, { busy: false });
  await renewal.submit('wrong');
  assert.deepEqual(renewal.snapshot().prompt, { busy: false, error: renewalText.wrongKey });
  await renewal.submit('right');
  await Promise.all(waiting);
  assert.equal(renewal.snapshot().prompt, undefined);
  assert.deepEqual(keys, ['wrong', 'right']);
  assert.ok(changes >= 4);
});

test('a cancelled prompt fails the waiting requests and asks no more until the user signs in again', async () => {
  let now = 0;
  const renewal = loginRenewal({ app: () => ({}), now: () => now, signIn: async () => undefined });
  const waiting = renewal.renew();
  renewal.cancel();
  await assert.rejects(waiting, { message: renewalText.declined });
  assert.equal(renewal.snapshot().declined, true);
  await assert.rejects(renewal.renew(), { message: renewalText.declined });
  assert.equal(renewal.snapshot().prompt, undefined);
  // 「重新登录」 opens the prompt again; a sign-in ends the refusal.
  renewal.reopen();
  await renewal.submit('right');
  assert.deepEqual(renewal.snapshot(), { declined: false });
  // A lost login right after it was a request sent before it: it goes again without asking.
  await renewal.renew();
  now = 10_000;
  const again = renewal.renew();
  assert.deepEqual(renewal.snapshot().prompt, { busy: false });
  // Signing in through the page's own dialog lets the waiting request go on too.
  renewal.reset();
  await again;
  assert.deepEqual(renewal.snapshot(), { declined: false });
});

test('cancelling the prompt while it signs in aborts the sign-in (owner 12-03): the waiting requests fail as cancelled, even if the host answers after', async () => {
  const signals: AbortSignal[] = [];
  const answers: PromiseWithResolvers<void>[] = [];
  const renewal = loginRenewal({ app: () => undefined, now: () => 0, signIn: (_key, signal) => {
    signals.push(signal);
    const answer = Promise.withResolvers<void>();
    answers.push(answer);
    return answer.promise;
  } });
  const waiting = renewal.renew();
  const submitted = renewal.submit('right');
  assert.deepEqual(renewal.snapshot().prompt, { busy: true });
  renewal.cancel();
  assert.equal(signals[0].aborted, true);
  assert.deepEqual(renewal.snapshot(), { declined: true });
  await assert.rejects(waiting, { message: renewalText.declined });
  // The host's late answer changes nothing: no renewal, no error put back on a prompt that is gone.
  answers[0].resolve();
  await submitted;
  assert.deepEqual(renewal.snapshot(), { declined: true });
  await assert.rejects(renewal.renew(), { message: renewalText.declined });
  // The next sign-in from 「重新登录」 is a fresh one.
  renewal.reopen();
  const again = renewal.submit('right');
  assert.equal(signals[1].aborted, false);
  answers[1].resolve();
  await again;
  assert.deepEqual(renewal.snapshot(), { declined: false });
});

test('in the iPhone app the shell signs in again the same way (bridge reauth, platform ios): one call, no prompt, a refusal kept a minute', async () => {
  const asked: number[] = [];
  let answer = true;
  let now = 0;
  // As V/ios Bridge.swift's shim: reauth answers true or false only; no workstations.
  const iphone = { platform: 'ios' as const, version: '0.3.0 (1)', reauth: async () => { asked.push(now); return answer; } };
  const renewal = loginRenewal({ app: () => iphone, signIn: noSignIn, now: () => now });
  await Promise.all([renewal.renew(), renewal.renew(), renewal.renew()]);
  assert.deepEqual(asked, [0]);
  assert.equal(renewal.snapshot().prompt, undefined);
  answer = false;
  now = 10_000;
  await assert.rejects(renewal.renew(), { message: renewalText.shellFailed });
  now = 69_999;
  await assert.rejects(renewal.renew(), { message: renewalText.shellFailed });
  assert.deepEqual(asked, [0, 10_000]);
  answer = true;
  now = 70_001;
  await renewal.renew();
  assert.deepEqual(asked, [0, 10_000, 70_001]);
  assert.equal(renewal.snapshot().prompt, undefined);
});

test('in the Android app the shell signs in again with the device credential, once for every lost login at once, no prompt', async () => {
  const asked: number[] = [];
  let answer = true;
  let now = 0;
  const android = { platform: 'android' as const, reauth: async () => { asked.push(now); await Promise.resolve(); return answer; } };
  const renewal = loginRenewal({ app: () => android, signIn: noSignIn, now: () => now });
  await Promise.all([renewal.renew(), renewal.renew()]);
  assert.deepEqual(asked, [0]);
  assert.equal(renewal.snapshot().prompt, undefined);
  // The device was removed or the host key rotated: the shell says so itself; the page fails the requests with a
  // sentence and does not ask again for a minute (every device login it refuses counts towards the host's limit).
  answer = false;
  now = 10_000;
  await assert.rejects(renewal.renew(), { message: renewalText.shellFailed });
  now = 30_000;
  await assert.rejects(renewal.renew(), { message: renewalText.shellFailed });
  assert.deepEqual(asked, [0, 10_000]);
  assert.equal(renewal.snapshot().prompt, undefined);
  // A shell without reauth (an older Android app) falls back to the key prompt.
  const older = loginRenewal({ app: () => ({ platform: 'android' }), signIn: async () => undefined, now: () => 0 });
  void older.renew();
  assert.deepEqual(older.snapshot().prompt, { busy: false });
});
