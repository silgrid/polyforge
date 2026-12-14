import assert from 'node:assert/strict';
import test from 'node:test';
import { WriteRefused } from '../../../packages/contract/src/index.ts';
import { PageTransport } from '@polyforge/ui/kit/requests';
import { loginFetch, loginRenewal, renewalText } from '@polyforge/ui/kit/browser';

// The pages that fetch on their own (work items, memory, the scope picker, AIHub, host update, settings) meet a lost
// login like the transport does (pi-web.ts request): a 401 that says the host did nothing (a GET, or a write's with
// `accepted: false`) renews the login once and the same request goes again once; anything else is the 401 it was.
const lost = (write: boolean) => Response.json(write ? { error: '主机登录已失效，请重新登录。', accepted: false, ok: false, outcome: 'refused' }
  : { error: '主机登录已失效，请重新登录。', accepted: false }, { status: 401 });

/** A host whose login is gone until `relogin` runs; `served` lists the requests a route handled (not the 401s). */
function expiringHost(answer: (path: string, init: RequestInit) => Response = () => Response.json({ ok: true })) {
  let signedIn = false;
  const served: string[] = [];
  const sent: string[] = [];
  const send: typeof fetch = async (input, init = {}) => {
    const line = `${init.method ?? 'GET'} ${String(input)}`;
    sent.push(line);
    init.signal?.throwIfAborted();
    if (!signedIn) return lost((init.method ?? 'GET') !== 'GET');
    served.push(line);
    return answer(String(input), init);
  };
  let renewals = 0;
  const relogin = async () => { renewals++; signedIn = true; };
  return { send, relogin, served, sent, renewals: () => renewals };
}

test('a read that meets a lost login renews it once and is read again', async () => {
  const host = expiringHost(() => Response.json({ items: [] }));
  const fetchWithLogin = loginFetch(host.send, () => host.relogin);
  const response = await fetchWithLogin('/api/memory?q=x', { credentials: 'same-origin' });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { items: [] });
  assert.equal(host.renewals(), 1);
  assert.deepEqual(host.served, ['GET /api/memory?q=x']);
});

test('a write the host refused at its login check goes again once after the renewal and is applied once', async () => {
  const host = expiringHost();
  const fetchWithLogin = loginFetch(host.send, () => host.relogin);
  const response = await fetchWithLogin('/api/polyforge/work-items', { method: 'POST', body: '{"goal":"g"}' });
  assert.equal(response.status, 200);
  assert.deepEqual([host.renewals(), host.served], [1, ['POST /api/polyforge/work-items']]);
});

test('a write\'s 401 without accepted:false, the login request itself, and a second 401 are not sent again', async () => {
  let renewals = 0;
  const relogin = async () => { renewals++; };
  const sent: string[] = [];
  const answering = (response: () => Response): typeof fetch => async (input, init = {}) => {
    sent.push(`${init.method ?? 'GET'} ${String(input)}`);
    return response();
  };
  // Whether the host acted on it is not known: never repeated, and no renewal for it.
  const bare = await loginFetch(answering(() => Response.json({ error: 'nope' }, { status: 401 })), () => relogin)('/api/host/update', { method: 'POST' });
  assert.deepEqual([bare.status, await bare.json(), renewals, sent], [401, { error: 'nope' }, 0, ['POST /api/host/update']]);
  // A wrong key on /api/web-auth is the answer, not a lost login.
  sent.length = 0;
  const wrongKey = await loginFetch(answering(() => lost(true)), () => relogin)('/api/web-auth', { method: 'POST' });
  assert.deepEqual([wrongKey.status, renewals, sent], [401, 0, ['POST /api/web-auth']]);
  // Still refused after the renewal: one renewal, one repeat, then that 401.
  sent.length = 0;
  const stuck = await loginFetch(answering(() => lost(false)), () => relogin)('/api/workspaces');
  assert.deepEqual([stuck.status, renewals, sent], [401, 1, ['GET /api/workspaces', 'GET /api/workspaces']]);
});

test('a renewal that fails answers 401 with the renewal\'s reason, the host\'s fields kept, and sends nothing again', async () => {
  const host = expiringHost();
  const fetchWithLogin = loginFetch(host.send, () => async () => { throw new Error('登录已过期，自动重新登录未成功：办公室 拒绝了密钥。'); });
  const response = await fetchWithLogin('/api/polyforge/work-items', { method: 'POST', body: '{}' });
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: '登录已过期，自动重新登录未成功：办公室 拒绝了密钥。', accepted: false, ok: false, outcome: 'refused' });
  assert.deepEqual(host.sent, ['POST /api/polyforge/work-items']);
});

test('the caller\'s abort ends the wait for the renewal; the time spent signing in does not count against timeoutMs', async () => {
  const host = expiringHost();
  const waiting = Promise.withResolvers<void>();
  const fetchWithLogin = loginFetch(host.send, () => async () => { await waiting.promise; await host.relogin(); });
  const controller = new AbortController();
  const read = fetchWithLogin('/api/workspaces', { signal: controller.signal });
  await new Promise(resolve => setTimeout(resolve, 5));
  controller.abort();
  await assert.rejects(read, { name: 'AbortError' });
  assert.deepEqual(host.sent, ['GET /api/workspaces']);
  // Each attempt has its own timeout: a sign-in longer than it still lets the request go again.
  const slow = loginFetch(host.send, () => async () => { await new Promise(resolve => setTimeout(resolve, 60)); await host.relogin(); });
  const response = await slow('/api/host/update', { timeoutMs: 20 });
  assert.equal(response.status, 200);
  waiting.resolve();
});

test('without a page renewal (a page with no transport) it is a plain fetch', async () => {
  const host = expiringHost();
  const response = await loginFetch(host.send, () => undefined)('/api/memory');
  assert.deepEqual([response.status, host.sent], [401, ['GET /api/memory']]);
});

test('a session dialog answer whose login cannot be renewed is refused with the reason, never unknown', async () => {
  const host = expiringHost(() => Response.json({ success: true }));
  const api = new PageTransport('https://work.example', 'browser', host.send, async () => { throw new Error(renewalText.declined); });
  await assert.rejects(api.command('s1', { type: 'extension_ui_response', id: 'r1', confirmed: true }),
    (error: unknown) => error instanceof WriteRefused && error.message === renewalText.declined);
  assert.deepEqual(host.served, []);
});

test('when the page shows its own sign-in, the prompt and the notice give way and lost logins fail at once until it signs in', async () => {
  const renewal = loginRenewal({ app: () => undefined, now: () => 0, signIn: async () => undefined });
  // After 「稍后」 the connection expires too: the page's login page is the one way back, the notice goes.
  const first = renewal.renew();
  renewal.cancel();
  await assert.rejects(first, { message: renewalText.declined });
  assert.equal(renewal.snapshot().declined, true);
  renewal.standDown();
  assert.deepEqual(renewal.snapshot(), { declined: false });
  await assert.rejects(renewal.renew(), { message: renewalText.declined });
  assert.deepEqual(renewal.snapshot(), { declined: false });
  // An open prompt gives way too, failing whatever waited for it.
  renewal.reset();
  const waiting = renewal.renew();
  assert.deepEqual(renewal.snapshot().prompt, { busy: false });
  renewal.standDown();
  await assert.rejects(waiting, { message: renewalText.declined });
  assert.deepEqual(renewal.snapshot(), { declined: false });
  // The page's own sign-in brings the prompt back for the next lost login.
  renewal.reset();
  void renewal.renew().catch(() => undefined);
  assert.deepEqual(renewal.snapshot().prompt, { busy: false });
});
