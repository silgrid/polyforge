// routes (polyforge#286 dev.29 E0, F14; dev.30 ROUTES): the in-process dispatch over the station's rows
// (STATION_ROUTES, test/engine/routes.test.ts pins the set) — Go's two layers (Host table, then the routed Cell's
// table), ServeMux's 404/405, the Cell from the identity, writeErrOf at the handler boundary.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PfError } from '@polyforge/kernel';
import type { EngineResponse } from '../../../pf/src/kernel/index.ts';
import { STATION_ROUTES } from '../../src/engine/station.ts';
import { DEFAULT_PROFILE, answerError, answerErrorOf, answerJSON, type Hub, type HubResolver, type Identity, type RouteRequest } from '@polyforge/contract/host';
import { MAX_BODY_BYTES, Router } from '@polyforge/identity';

const T = { timeout: 5_000 };
const user: Identity = { kind: 'user', profile: '' };
const dec = (b: Uint8Array) => Buffer.from(b).toString('utf8');
const key = (r: { scope: string; method: string; path: string }) => `${r.scope} ${r.method} ${r.path}`;

/** A Host with Cells default and alpha; any other profile is DAEMON-404 (Go routeTo). */
function cells(): HubResolver & { asked: string[] } {
  const known = new Map<string, Hub>([[DEFAULT_PROFILE, { profile: DEFAULT_PROFILE }], ['alpha', { profile: 'alpha' }]]);
  const asked: string[] = [];
  return {
    asked,
    resolve(profile: string): Hub {
      asked.push(profile);
      const c = known.get(profile);
      if (!c) throw new PfError('DAEMON-404', `unknown profile ${JSON.stringify(profile)}`);
      return c;
    },
  };
}

/** A handler answering what it saw. */
function echo(tag: string) {
  return async (r: RouteRequest): Promise<EngineResponse> =>
    answerJSON(
      200,
      JSON.stringify({
        tag,
        method: r.method,
        path: r.path,
        rawQuery: r.rawQuery,
        params: r.params,
        cell: r.hub?.profile ?? null,
        identity: r.identity.kind,
        headers: r.headers,
        body: dec(r.body),
      }),
    );
}

async function call(router: Router, method: string, path: string, identity: Identity = user, extra: { headers?: Record<string, string>; body?: string } = {}) {
  const res = await router.dispatch({ method, path, headers: extra.headers, body: extra.body === undefined ? null : Buffer.from(extra.body) }, identity);
  return { status: res.status, headers: res.headers, text: dec(res.body), json: () => JSON.parse(dec(res.body)) };
}

/** A router serving every row of STATION_ROUTES with echo(its key). */
function station(cs: HubResolver = cells()): Router {
  const router = new Router({ hubs: cs });
  for (const row of STATION_ROUTES) router.registerRoute(row.method, row.path, row.scope, echo(key(row)));
  return router;
}

test('registerRoute serves a row once; routes() lists the rows served, the Host\'s first, with the guard\'s userOnly', T, async () => {
  const router = new Router({ hubs: cells() });
  router.registerRoute('POST', '/jobs/{wi}/answer', 'cell', echo('answer'));
  assert.throws(() => router.registerRoute('POST', '/jobs/{wi}/answer', 'cell', echo('again')), /already has a handler/);
  router.registerRoute('POST', '/jobs/{wi}/answer', 'host', echo('host answer'));
  router.registerRoute('GET', '/events', 'host', echo('events'));
  router.registerRoute('GET', '/status', 'host', echo('status'));
  assert.deepEqual(router.routes(), [
    { scope: 'host', method: 'POST', path: '/jobs/{wi}/answer', userOnly: false },
    { scope: 'host', method: 'GET', path: '/events', userOnly: true },
    { scope: 'host', method: 'GET', path: '/status', userOnly: false },
    { scope: 'cell', method: 'POST', path: '/jobs/{wi}/answer', userOnly: false },
  ]);
  assert.equal((await call(router, 'POST', '/jobs/wi_1/pause')).status, 404, 'a row nobody registered is not served');
  const of = (scope: string) => STATION_ROUTES.filter((r) => r.scope === scope).map(key);
  assert.deepEqual(station().routes().map(key), [...of('host'), ...of('cell')]);
});

test('Host rows first, everything else served by the Cell named by the identity', T, async () => {
  const cs = cells();
  const router = station(cs);
  const s = (await call(router, 'GET', '/status')).json();
  assert.equal(s.tag, 'host GET /status');
  assert.equal(s.cell, null);
  const w = (await call(router, 'GET', '/jobs/wi_1/watch')).json();
  assert.equal(w.tag, 'cell GET /jobs/{wi}/watch');
  assert.equal(w.cell, 'default');
  assert.equal((await call(router, 'GET', '/jobs/wi_1/watch', { kind: 'user', profile: 'alpha' })).json().cell, 'alpha');
  const step: Identity = { kind: 'step', claims: { cell: 'alpha', wi: 'wi_1', step: 's', round: 1, spawnN: 1, kind: 'step' } };
  assert.equal((await call(router, 'GET', '/jobs/wi_1/watch', step, { headers: { 'X-PF-Profile': 'default' } })).json().cell, 'alpha');
  const nobody = await call(router, 'GET', '/jobs/wi_1/watch', { kind: 'user', profile: 'ghost' });
  assert.equal(nobody.status, 404);
  assert.equal(nobody.text, '{"code":"DAEMON-404","detail":"unknown profile \\"ghost\\""}\n');
  assert.deepEqual(cs.asked, ['default', 'alpha', 'alpha', 'ghost']);
});

test('ServeMux answers: 404 for no path, 405 with Allow for another method, HEAD on a GET row', T, async () => {
  const router = station();
  for (const p of ['/nope', '/status/', '/shutdown', '/decisions', '/jobs/wi_1', '/jobs/wi_1/answer/x']) {
    const r = await call(router, 'POST', p);
    assert.equal(r.status, 404, p);
    assert.equal(r.text, '404 page not found\n');
    assert.equal(r.headers['content-type'], 'text/plain; charset=utf-8');
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
  }
  const m = await call(router, 'GET', '/jobs/wi_1/answer');
  assert.equal(m.status, 405);
  assert.equal(m.text, 'Method Not Allowed\n');
  assert.equal(m.headers['allow'], 'POST');
  assert.equal((await call(router, 'DELETE', '/jobs/wi_1/overrides')).headers['allow'], 'GET, HEAD, POST');
  // a Host row's other method goes to the Cell's table, then the Allow of both tables answers (dev.30 ROUTES: 405,
  // dev.29 answered 404 for a path only the Host serves)
  const d = await call(router, 'GET', '/ops/pause');
  assert.equal(d.status, 405);
  assert.equal(d.headers['allow'], 'POST');
  assert.equal((await call(router, 'DELETE', '/profiles')).headers['allow'], 'GET, HEAD, POST');
  assert.equal((await call(router, 'POST', '/status')).headers['allow'], 'GET, HEAD');
  const head = await call(router, 'HEAD', '/jobs/wi_1/watch');
  assert.equal(head.status, 200);
  assert.equal(head.text, '');
});

test('params unescaped, path kept escaped, query raw; the most specific row wins', T, async () => {
  const router = station();
  const a = (await call(router, 'POST', '/jobs/proj%2342/answer?x=1&y=%20')).json();
  assert.equal(a.tag, 'cell POST /jobs/{wi}/answer');
  assert.deepEqual(a.params, { wi: 'proj#42' });
  assert.equal(a.path, '/jobs/proj%2342/answer');
  assert.equal(a.rawQuery, 'x=1&y=%20');
  const task: Identity = { kind: 'task', claims: { kind: 'task', cell: 'default', wi: 'w', spawnN: 1, round: 1, step: 't' } };
  assert.equal((await call(router, 'GET', '/task/memories/search?q=x', task)).json().tag, 'cell GET /task/memories/search');
  assert.deepEqual((await call(router, 'GET', '/task/memories/m%2F1', task)).json().params, { id: 'm/1' });
  const p = (await call(router, 'PUT', '/aihub/api/v1/work-items/p%231?a=b')).json();
  assert.equal(p.tag, 'host  /aihub/{path...}');
  assert.deepEqual(p.params, { path: 'api/v1/work-items/p#1' });
  assert.equal(p.path, '/aihub/api/v1/work-items/p%231');
  const bad = await call(router, 'GET', '/jobs/%zz/watch');
  assert.equal(bad.status, 400);
  assert.equal(bad.text, '400 Bad Request');
});

test('handlers see no Authorization or X-PF-Profile; the body as sent; the identity', T, async () => {
  const router = new Router({ hubs: cells() });
  router.registerRoute('POST', '/jobs/{wi}/answer', 'cell', echo('a'));
  const r = (
    await call(router, 'POST', '/jobs/w/answer', { kind: 'user', profile: 'alpha' }, {
      headers: { Authorization: 'Bearer x', 'X-PF-Profile': 'alpha', 'X-PF-User': 'u1', 'Content-Type': 'application/json' },
      body: '{"answer_text":"ok"}',
    })
  ).json();
  assert.deepEqual(r.headers, { 'x-pf-user': 'u1', 'content-type': 'application/json' });
  assert.equal(r.body, '{"answer_text":"ok"}');
  assert.equal(r.identity, 'user');
  assert.equal(r.cell, 'alpha');
});

test('the guard runs first: an agent write is DAEMON-403 before any Cell or handler', T, async () => {
  const cs = cells();
  const router = station(cs);
  const step: Identity = { kind: 'step', claims: { cell: 'default', wi: 'wi_a', step: 's1', round: 1, spawnN: 2, kind: 'step' } };
  const c = await call(router, 'POST', '/jobs/wi_a/claim', step);
  assert.equal(c.status, 403);
  assert.deepEqual(c.json(), {
    code: 'DAEMON-403',
    detail: 'POST /jobs/wi_a/claim refused: the caller (step s1, spawn 2) belongs to the step process tree of work item wi_a — a step agent must never drive the daemon; only a human session may',
  });
  assert.equal((await call(router, 'POST', '/nope', step)).status, 403);
  assert.equal((await call(router, 'GET', '/profiles', step)).status, 403);
  assert.deepEqual(cs.asked, []);
  assert.equal((await call(router, 'POST', '/step/call', step)).json().tag, 'cell POST /step/call');
  assert.equal((await call(router, 'GET', '/status', step)).json().tag, 'host GET /status');
});

test('writeErrOf at the handler boundary: a PfError verbatim, anything else DAEMON-500', T, async () => {
  const router = new Router({ hubs: cells() });
  router.registerRoute('POST', '/jobs/{wi}/claim', 'cell', async () => {
    throw new Error('outer', { cause: new PfError('CORE-409', 'version moved') });
  });
  router.registerRoute('POST', '/jobs/{wi}/pause', 'cell', async () => {
    throw new TypeError('boom');
  });
  const a = await call(router, 'POST', '/jobs/w/claim');
  assert.equal(a.status, 409);
  assert.equal(a.text, '{"code":"CORE-409","detail":"version moved"}\n');
  const b = await call(router, 'POST', '/jobs/w/pause');
  assert.equal(b.status, 500);
  assert.equal(b.text, '{"code":"DAEMON-500","detail":"boom"}\n');
});

test('dispatch rejects only when the caller aborted', T, async () => {
  const router = new Router({ hubs: cells() });
  let seen: AbortSignal | null = null;
  router.registerRoute('POST', '/jobs/{wi}/wrap', 'cell', (r) => {
    seen = r.signal;
    return new Promise((_, reject) => r.signal.addEventListener('abort', () => reject(new Error('gone'))));
  });
  const ac = new AbortController();
  const p = router.dispatch({ method: 'POST', path: '/jobs/w/wrap', signal: ac.signal }, user);
  await new Promise((r) => setTimeout(r, 10));
  ac.abort(new Error('caller left'));
  await assert.rejects(p, /caller left/);
  assert.ok(seen);
  const early = new AbortController();
  early.abort(new Error('never sent'));
  await assert.rejects(router.dispatch({ method: 'GET', path: '/status', signal: early.signal }, user), /never sent/);
});

test('dispatch(req, identity) is the in-process call (F1): the user identity names the Cell', T, async () => {
  const router = new Router({ hubs: cells() });
  router.registerRoute('GET', '/jobs/{wi}/params', 'cell', echo('params'));
  const r = await router.dispatch({ method: 'GET', path: '/jobs/wi_9/params?x=y' }, { kind: 'user', profile: 'alpha' });
  assert.equal(r.status, 200);
  const j = JSON.parse(dec(r.body));
  assert.equal(j.cell, 'alpha');
  assert.deepEqual(j.params, { wi: 'wi_9' });
});

test('row policy applies before resource lookup, even when the handler would answer anyone', T, async () => {
  const cs = cells();
  const router = station(cs);
  for (const [method, path] of [['GET', '/task/memories/search'], ['POST', '/step/call'], ['POST', '/task/analysis-write']]) {
    assert.equal((await call(router, method, path)).status, 403);
  }
  assert.deepEqual(cs.asked, []);
  assert.throws(() => router.registerRoute('GET', '/missing', 'cell', echo('missing')), /undeclared/);
});

test('the answer helpers are Go writeJSON/writeErr/writeErrOf; the body bound is 32 MiB', T, () => {
  const j = answerJSON(201, '{"a":1}');
  assert.equal(j.status, 201);
  assert.deepEqual(j.headers, { 'content-type': 'application/json' });
  assert.equal(dec(j.body), '{"a":1}\n');
  const e = answerError('DAEMON-409', 'busy <now> & then');
  assert.equal(e.status, 409);
  assert.equal(dec(e.body), '{"code":"DAEMON-409","detail":"busy \\u003cnow\\u003e \\u0026 then"}\n');
  assert.equal(answerError('DAEMON-400', '').status, 400);
  assert.equal(dec(answerError('DAEMON-400', '').body), '{"code":"DAEMON-400"}\n');
  assert.equal(answerErrorOf('a string').status, 500);
  assert.equal(dec(answerErrorOf('a string').body), '{"code":"DAEMON-500","detail":"a string"}\n');
  assert.equal(MAX_BODY_BYTES, 32 * 1024 * 1024);
});
