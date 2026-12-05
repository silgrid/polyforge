// routes (polyforge#286 dev.29 E0, F14): the station's table against conformance/tables/uds-routes.json, and the
// in-process dispatch — Go's two layers (Host table, "/" forward to the routed Cell's table), ServeMux's 404/405,
// 501 for a row without a handler, the Cell from the identity, writeErrOf at the handler boundary.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UDS_ROUTES } from '@polyforge/pf-core/contract';
import { PfError } from '@polyforge/pf-core/errors';
import type { EngineResponse } from '@polyforge/pf-cli/kernel';
import {
  CUT_ROUTES,
  DEFAULT_PROFILE,
  MAX_BODY_BYTES,
  Router,
  STATION_ROUTES,
  answerError,
  answerErrorOf,
  answerJSON,
  type Cell,
  type CellResolver,
  type Identity,
  type RouteRequest,
} from '../../src/routes/index.ts';

const T = { timeout: 5_000 };
const user: Identity = { kind: 'user', profile: '' };
const dec = (b: Uint8Array) => Buffer.from(b).toString('utf8');
const key = (r: { scope: string; method: string; path: string }) => `${r.scope} ${r.method} ${r.path}`;

/** A Host with Cells default and alpha; any other profile is DAEMON-404 (Go routeTo). */
function cells(): CellResolver & { asked: string[] } {
  const known = new Map<string, Cell>([[DEFAULT_PROFILE, { profile: DEFAULT_PROFILE }], ['alpha', { profile: 'alpha' }]]);
  const asked: string[] = [];
  return {
    asked,
    resolve(profile: string): Cell {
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
        cell: r.cell?.profile ?? null,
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

test('the table is uds-routes.json minus the cut rows minus the Host forward: Host 8, Cell 25', T, () => {
  const go = UDS_ROUTES.filter((r) => !(r.layer === 'host' && r.path === '/')).map((r) => `${r.layer} ${r.method} ${r.path}`);
  const cut = CUT_ROUTES.map(key);
  for (const c of cut) assert.ok(go.includes(c), `cut row ${c} is a dev.28 row`);
  assert.equal(new Set(cut).size, cut.length);
  for (const c of CUT_ROUTES) assert.ok(c.reason.length > 0);
  assert.deepEqual(STATION_ROUTES.map(key), go.filter((k) => !cut.includes(k)));
  assert.equal(STATION_ROUTES.filter((r) => r.scope === 'host').length, 8);
  assert.equal(STATION_ROUTES.filter((r) => r.scope === 'cell').length, 25);
  for (const r of STATION_ROUTES) {
    const g = UDS_ROUTES.find((x) => x.layer === r.scope && x.method === r.method && x.path === r.path);
    assert.equal(r.handler, g?.handler);
    assert.equal(r.site, g?.site);
  }
});

test('registerRoute attaches to a table row only, once', T, () => {
  const router = new Router({ cells: cells() });
  router.registerRoute('POST', '/jobs/{wi}/answer', 'cell', echo('answer'));
  assert.throws(() => router.registerRoute('POST', '/jobs/{wi}/answer', 'cell', echo('again')), /already has a handler/);
  assert.throws(() => router.registerRoute('POST', '/shutdown', 'host', echo('x')), /not a row of the station's table/);
  assert.throws(() => router.registerRoute('POST', '/submit', 'cell', echo('x')), /not a row of the station's table/);
  assert.throws(() => router.registerRoute('POST', '/jobs/{wi}/answer', 'host', echo('x')), /not a row of the station's table/);
  assert.throws(() => router.registerRoute('', '/', 'host', echo('x')), /not a row of the station's table/);
  assert.equal(router.unregistered().length, STATION_ROUTES.length - 1);
  assert.equal(router.unregistered().some((r) => r.path === '/jobs/{wi}/answer' && r.method === 'POST'), false);
});

test('a row without a handler answers 501 (transitional), and T can list them', T, async () => {
  const router = new Router({ cells: cells() });
  const r = await call(router, 'POST', '/jobs/wi_1/pause');
  assert.equal(r.status, 501);
  assert.equal(r.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(r.text, 'POST /jobs/{wi}/pause: this route has no handler in this build of the TS station yet\n');
  const h = await call(router, 'GET', '/profiles');
  assert.equal(h.status, 501);
  for (const row of STATION_ROUTES) router.registerRoute(row.method, row.path, row.scope, echo(row.handler));
  assert.deepEqual(router.unregistered(), []);
});

test('Host rows first, everything else forwarded to the Cell named by the identity', T, async () => {
  const cs = cells();
  const router = new Router({ cells: cs });
  for (const row of STATION_ROUTES) router.registerRoute(row.method, row.path, row.scope, echo(`${row.scope}:${row.handler}`));
  const s = (await call(router, 'GET', '/status')).json();
  assert.equal(s.tag, 'host:h.statusRoute');
  assert.equal(s.cell, null);
  const w = (await call(router, 'GET', '/jobs/wi_1/watch')).json();
  assert.equal(w.tag, 'cell:d.watchSnapshotRoute');
  assert.equal(w.cell, 'default');
  assert.equal((await call(router, 'GET', '/jobs/wi_1/watch', { kind: 'user', profile: 'alpha' })).json().cell, 'alpha');
  const step: Identity = { kind: 'step', claims: { cell: 'alpha', wi: 'wi_1', step: 's', round: 1, spawnN: 1, kind: 'step' } };
  assert.equal((await call(router, 'GET', '/jobs/wi_1/watch', step, { headers: { 'X-PF-Profile': 'default' } })).json().cell, 'alpha');
  const nobody = await call(router, 'GET', '/jobs/wi_1/watch', { kind: 'user', profile: 'ghost' });
  assert.equal(nobody.status, 404);
  assert.equal(nobody.text, '{"code":"DAEMON-404","detail":"unknown profile \\"ghost\\""}\n');
  assert.deepEqual(cs.asked, ['default', 'alpha', 'alpha', 'ghost']);
});

test('a host handler forwards to the routed Cell (Go Host.forward); a cell handler cannot', T, async () => {
  const router = new Router({ cells: cells() });
  router.registerRoute('GET', '/status', 'host', async (r) => (r.identity.kind === 'user' && r.identity.profile !== '' ? r.forward() : answerJSON(200, '"aggregate"')));
  router.registerRoute('GET', '/status', 'cell', async (r) => answerJSON(200, JSON.stringify(`cell ${r.cell?.profile}`)));
  router.registerRoute('GET', '/jobs/{wi}/watch', 'cell', async (r) => r.forward());
  assert.equal((await call(router, 'GET', '/status')).text, '"aggregate"\n');
  assert.equal((await call(router, 'GET', '/status', { kind: 'user', profile: 'alpha' })).text, '"cell alpha"\n');
  const bad = await call(router, 'GET', '/jobs/w/watch');
  assert.equal(bad.status, 500);
  assert.match(bad.json().detail, /forward serves a Host route only/);
});

test('ServeMux answers: 404 for no path, 405 with Allow for another method, HEAD on a GET row', T, async () => {
  const router = new Router({ cells: cells() });
  for (const row of STATION_ROUTES) router.registerRoute(row.method, row.path, row.scope, echo(row.handler));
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
  // a Host row's other method is forwarded (Go: "/" matches every method), and the Cell table answers
  const d = await call(router, 'GET', '/ops/drain');
  assert.equal(d.status, 404);
  const head = await call(router, 'HEAD', '/jobs/wi_1/watch');
  assert.equal(head.status, 200);
  assert.equal(head.text, '');
});

test('params unescaped, path kept escaped, query raw; the most specific row wins', T, async () => {
  const router = new Router({ cells: cells() });
  for (const row of STATION_ROUTES) router.registerRoute(row.method, row.path, row.scope, echo(row.handler));
  const a = (await call(router, 'POST', '/jobs/proj%2342/answer?x=1&y=%20')).json();
  assert.equal(a.tag, 'd.answerRoute');
  assert.deepEqual(a.params, { wi: 'proj#42' });
  assert.equal(a.path, '/jobs/proj%2342/answer');
  assert.equal(a.rawQuery, 'x=1&y=%20');
  assert.equal((await call(router, 'GET', '/task/memories/search?q=x')).json().tag, 'd.taskSearchRoute');
  assert.deepEqual((await call(router, 'GET', '/task/memories/m%2F1')).json().params, { id: 'm/1' });
  const p = (await call(router, 'PUT', '/aihub/api/v1/work-items/p%231?a=b')).json();
  assert.equal(p.tag, 'h.proxyRoute');
  assert.deepEqual(p.params, { path: 'api/v1/work-items/p#1' });
  assert.equal(p.path, '/aihub/api/v1/work-items/p%231');
  const bad = await call(router, 'GET', '/jobs/%zz/watch');
  assert.equal(bad.status, 400);
  assert.equal(bad.text, '400 Bad Request');
});

test('handlers see no Authorization or X-PF-Profile; the body as sent; the identity', T, async () => {
  const router = new Router({ cells: cells() });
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
  const router = new Router({ cells: cs });
  for (const row of STATION_ROUTES) router.registerRoute(row.method, row.path, row.scope, echo(row.handler));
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
  assert.equal((await call(router, 'POST', '/step/call', step)).json().tag, 'd.stepCallRoute');
  assert.equal((await call(router, 'GET', '/status', step)).json().tag, 'h.statusRoute');
});

test('writeErrOf at the handler boundary: a PfError verbatim, anything else DAEMON-500', T, async () => {
  const router = new Router({ cells: cells() });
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
  const router = new Router({ cells: cells() });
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
  const router = new Router({ cells: cells() });
  router.registerRoute('GET', '/jobs/{wi}/params', 'cell', echo('params'));
  const r = await router.dispatch({ method: 'GET', path: '/jobs/wi_9/params?x=y' }, { kind: 'user', profile: 'alpha' });
  assert.equal(r.status, 200);
  const j = JSON.parse(dec(r.body));
  assert.equal(j.cell, 'alpha');
  assert.deepEqual(j.params, { wi: 'wi_9' });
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
