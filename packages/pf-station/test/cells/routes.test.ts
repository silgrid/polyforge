// routes (polyforge#286 dev.29 E5): the Cell face's seven rows behind E0's Router, with CellRegistry as its
// CellResolver. Gate G2 (multi-Cell): the user face's X-PF-Profile reaches the second Cell, a token's claims.cell
// routes it. Gate G6: a step or task token never reaches a Host write row (or the /aihub proxy, or a Cell config
// write) — DAEMON-403 before any handler runs. O-a: the cell op's Host sequence (verify-key, write, POST /profiles)
// is callable in-process through Router.transport.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Plan, unknownProfileDetail } from '@polyforge/pf-core/config';
import type { Claims } from '@polyforge/pf-engine/token';
import { Router, answerJSON, type Identity } from '../../src/routes/index.ts';
import { CELLS_ROUTES, loadOrCreateMachineKey, registerCells, setMachineKey, writeIdentity } from '../../src/cells/index.ts';
import { configOf, coreOf, keyUserHub, realHub, testCell, testHost } from './harness.ts';

const T = { timeout: 20_000 };
const dec = (b: Uint8Array) => Buffer.from(b).toString('utf8');
const user = (profile = ''): Identity => ({ kind: 'user', profile });
const agent = (kind: 'step' | 'task', cell: string): Identity => ({
  kind,
  claims: { cell, wi: 'wi_1', step: kind === 'task' ? 'tsk_1' : 'build', round: 1, spawnN: 1, kind } satisfies Claims,
});

/** A Host with the default Cell and a serving second Cell, the cells routes and a probe on a Cell-layer read (GET /jobs/{wi}/overrides). */
async function host(t: Parameters<typeof testHost>[0]) {
  const h = testHost(t);
  h.writeCell('second', 'server = "http://second.test:8420"\napi_key = "k-second"\n');
  const second = testCell({
    profile: 'second',
    dataDir: join(h.data, 'cells', 'second'),
    configPath: join(h.conf, 'cli-second.toml'),
    server: 'http://second.test:8420',
    apiKey: 'k-second',
    file: configOf('server = "http://second.test:8420"\napi_key = "k-second"\n', join(h.conf, 'cli-second.toml')),
  });
  h.reg.install({ profile: 'second', file: join(h.conf, 'cli-second.toml'), cell: second.cell, invalid: '', removed: false });
  h.reg.install({ profile: 'broken', file: join(h.conf, 'cli-broken.toml'), cell: null, invalid: 'load failure: bad file', removed: false });
  const router = new Router({ cells: h.reg });
  registerCells(router, { registry: h.reg, stampSessionWriter: null });
  router.registerRoute('GET', '/jobs/{wi}/overrides', 'cell', async (req) => answerJSON(200, JSON.stringify(req.cell!.profile)));
  const call = async (method: string, path: string, id: Identity, body?: unknown) => {
    const res = await router.dispatch({ method, path, body: body === undefined ? null : Buffer.from(JSON.stringify(body)) }, id);
    return { status: res.status, text: dec(res.body), headers: res.headers };
  };
  return { ...h, second, router, call };
}

test('the seven rows are registered and the rest of the table is untouched', T, (t) => {
  const h = testHost(t);
  const router = new Router({ cells: h.reg });
  registerCells(router, { registry: h.reg, stampSessionWriter: null });
  const left = new Set(router.unregistered().map((r) => `${r.scope} ${r.method} ${r.path}`));
  for (const r of CELLS_ROUTES) assert.equal(left.has(`${r.scope} ${r.method} ${r.path}`), false, `${r.method} ${r.path}`);
  assert.throws(() => registerCells(router, { registry: h.reg, stampSessionWriter: null }), /already has a handler/);
});

test('G2: X-PF-Profile reaches the second Cell; a token routes by claims.cell; unknown and runtime-less Cells are DAEMON-404', T, async (t) => {
  const h = await host(t);
  assert.equal((await h.call('GET', '/jobs/wi_1/overrides', user('second'))).text, '"second"\n');
  assert.equal((await h.call('GET', '/jobs/wi_1/overrides', user(''))).text, '"default"\n');
  assert.equal((await h.call('GET', '/jobs/wi_1/overrides', agent('step', 'second'))).text, '"second"\n', 'a step token: its claims.cell');
  assert.equal((await h.call('GET', '/jobs/wi_1/overrides', agent('task', 'second'))).text, '"second"\n', 'a task token: its claims.cell');

  // the Cell layer's POST /config/check runs on the named Cell: only the second one holds the job
  h.second.rt.jobs = [{ workItem: 'wi_2', project: 'p', state: 'running' }];
  h.second.core.ports.live.setMapping(Plan.build([{ workspace: '/ws/a', projects: ['p'] }]));
  const refused = await h.call('POST', '/config/check', user('second'), { mapping: [] });
  assert.equal(refused.status, 409);
  assert.match(refused.text, /removes this Cell's last workspace while the Cell holds work \(job wi_2 \(running\)\)/);
  assert.deepEqual(JSON.parse((await h.call('POST', '/config/check', user(''), { mapping: [] })).text), { ok: true });

  // the user face's POST /config/reload with a profile is the Host's: it reloads the second Cell only
  h.second.rt.jobs = [];
  h.second.core.ports.live.setMapping(Plan.empty());
  writeFileSync(join(h.conf, 'cli-second.toml'), 'server = "http://second.test:8420"\napi_key = "k-second"\nclaude_bin = "/opt/claude"\n');
  h.second.rt.file = () => configOf('server = "http://second.test:8420"\napi_key = "k-second"\nclaude_bin = "/opt/claude"\n');
  const applied = await h.call('POST', '/config/reload', user('second'));
  assert.equal(applied.status, 200, applied.text);
  assert.deepEqual(JSON.parse(applied.text).outcomes, [{ key: 'claude_bin', class: 'live', status: 'applied' }]);
  assert.equal(h.second.core.ports.live.getClaudeBin(), '/opt/claude');
  assert.equal(h.def.core.ports.live.getClaudeBin(), '', 'the default Cell is untouched');

  const ghost = await h.call('GET', '/jobs/wi_1/overrides', user('ghost'));
  assert.equal(ghost.status, 404);
  assert.equal(JSON.parse(ghost.text).detail, unknownProfileDetail('ghost', h.conf));
  const broken = await h.call('GET', '/jobs/wi_1/overrides', user('broken'));
  assert.equal(broken.status, 404);
  assert.equal(JSON.parse(broken.text).detail, 'Cell "broken" has no live runtime: load failure: bad file — nothing was sent to any other Cell');
});

test('G6: a step or task token on a Host write row, the /aihub proxy or a Cell config write is DAEMON-403 before the handler', T, async (t) => {
  const h = await host(t);
  const rows: [string, string, unknown][] = [
    ['GET', '/profiles', undefined],
    ['POST', '/profiles', { profile: 'second' }],
    ['POST', '/profiles/second/verify-key', { api_key: 'k-x' }],
    ['POST', '/config/reload', undefined],
    ['GET', '/aihub/api/v1/work-items', undefined],
    ['POST', '/aihub/api/v1/memories', { type: 'session' }],
    ['POST', '/config/check', { mapping: [] }],
  ];
  for (const kind of ['step', 'task'] as const) {
    for (const cell of ['default', 'second']) {
      for (const [method, path, body] of rows) {
        const res = await h.call(method, path, agent(kind, cell), body);
        assert.equal(res.status, 403, `${kind}@${cell} ${method} ${path}: ${res.text}`);
        assert.equal(JSON.parse(res.text).code, 'DAEMON-403');
        if (path.startsWith('/aihub')) assert.match(JSON.parse(res.text).detail, /agents hold no AIHub access/);
      }
    }
  }
  assert.deepEqual(h.def.hub.forwards, [], 'no proxied request reached a hub');
  assert.deepEqual(h.second.hub.forwards, []);
  assert.deepEqual(h.def.rt.events, [], 'no reload ran');
  assert.deepEqual(h.second.rt.events, []);
});

test('the proxy forwards the escaped path, query and body through the named Cell\'s client and relays the answer', T, async (t) => {
  const h = await host(t);
  h.second.hub.forwardAnswer = async () => ({ status: 201, contentType: 'application/json; charset=utf-8', body: Buffer.from('{"id":"wi_9"}') });
  const res = await h.router.dispatch(
    { method: 'POST', path: '/aihub/api/v1/work-items/p%233/comments?x=1&y=%2F', headers: { 'Content-Type': 'application/json' }, body: Buffer.from('{"body":"hi"}') },
    user('second'),
  );
  assert.equal(res.status, 201);
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(dec(res.body), '{"id":"wi_9"}');
  assert.deepEqual(h.second.hub.forwards, [{ method: 'POST', pathQuery: '/api/v1/work-items/p%233/comments?x=1&y=%2F', body: '{"body":"hi"}', contentType: 'application/json' }]);
  assert.deepEqual(h.def.hub.forwards, []);
  const outside = await h.call('GET', '/aihub/web/index.html', user(''));
  assert.equal(outside.status, 400);
  assert.equal(JSON.parse(outside.text).detail, 'the data-plane proxy forwards /api/v1/* paths only (got /web/index.html)');
});

test('GET /profiles lists every Cell, valid or not, and the serving Cells\' workspace index', T, async (t) => {
  const h = await host(t);
  h.second.core.ports.live.setMapping(Plan.build([{ workspace: '/ws/b', projects: ['q', 'r'] }]));
  const res = await h.call('GET', '/profiles', user(''));
  assert.equal(res.status, 200);
  const body = JSON.parse(res.text);
  assert.equal(body.dir, h.conf);
  assert.deepEqual(
    body.profiles.map((p: { profile: string; state: string; valid: boolean }) => [p.profile, p.state, p.valid]),
    [
      ['default', 'serving', true],
      ['broken', 'invalid', false],
      ['second', 'serving', true],
    ],
  );
  assert.deepEqual(body.index, [{ profile: 'second', workspace: '/ws/b', projects: ['q', 'r'] }]);
});

test('O-a: the cell op\'s Host sequence runs in-process — verify-key, then POST /profiles applies the rotated key (pending drain)', T, async (t) => {
  const hubURL = await keyUserHub(t, { 'k-old': 'usr_1', 'k-new': 'usr_1', 'k-other': 'usr_2' });
  const hostToml = `server = "${hubURL}"\napi_key = "k-old"\n`;
  const h = testHost(t, hostToml);
  // the default Cell signs with its machine key and verifies through the real client (the key stays in the station)
  const def = testCell({ profile: 'default', dataDir: join(h.data, 'cells', 'default'), configPath: h.hostPath, server: hubURL, apiKey: 'k-old', file: configOf(hostToml, h.hostPath), newHub: realHub });
  h.reg.install({ profile: 'default', file: h.hostPath, cell: def.cell, invalid: '', removed: false });
  setMachineKey(def.core, await loadOrCreateMachineKey(def.core.dataDir));
  await writeIdentity(def.core.dataDir, { server: hubURL, user: 'usr_1' });
  def.core.ports.live.setMapping(Plan.empty());
  const router = new Router({ cells: h.reg });
  registerCells(router, { registry: h.reg, stampSessionWriter: null });
  const engine = router.transport(user(''));
  const post = (path: string, body: unknown) => engine.request({ method: 'POST', path, body: Buffer.from(JSON.stringify(body)) });

  const other = await post('/profiles/default/verify-key', { api_key: 'k-other' });
  assert.equal(other.status, 409);
  assert.match(dec(other.body), /belongs to another Hub user \(usr_2, the Cell's is usr_1\)/);
  assert.doesNotMatch(dec(other.body), /k-other/, 'the key is never echoed');
  const ok = await post('/profiles/default/verify-key', { api_key: 'k-new' });
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(dec(ok.body)), { profile: 'default', user: 'usr_1' });

  const rotated = `server = "${hubURL}"\napi_key = "k-new"\n`;
  writeFileSync(h.hostPath, rotated);
  def.rt.file = () => configOf(rotated, h.hostPath);
  const applied = await post('/profiles', { profile: 'default' });
  assert.equal(applied.status, 200, dec(applied.body));
  const out = JSON.parse(dec(applied.body));
  assert.deepEqual(out.pending, ['api_key']);
  assert.equal(out.outcomes[0].status, 'pending-drain');
  assert.doesNotMatch(dec(applied.body), /k-new|k-old/, 'no answer carries a key');
  assert.equal(coreOf(def.cell).pendingKey, 'k-new');
});

test('the proxy stamps a session memory create with the routed Cell\'s writer by default (E1\'s writerstamp)', T, async (t) => {
  const h = testHost(t);
  const router = new Router({ cells: h.reg });
  registerCells(router, { registry: h.reg }); // the production wiring: no stamp handed in
  const res = await router.dispatch({ method: 'POST', path: '/aihub/api/v1/memories', headers: { 'content-type': 'application/json' }, body: Buffer.from('{"type":"session","writer_kind":"me"}') }, user(''));
  assert.equal(res.status, 200, dec(res.body));
  assert.equal(h.def.hub.forwards.length, 1);
  assert.deepEqual(JSON.parse(h.def.hub.forwards[0]!.body), { type: 'session', writer_kind: 'session', writer_details: { cell: 'default', machine: 'm-default' } });
  const broken = await router.dispatch({ method: 'POST', path: '/aihub/api/v1/memories', body: Buffer.from('[1]') }, user(''));
  assert.equal(broken.status, 400, 'a body that cannot be stamped is refused, never forwarded');
  assert.equal(h.def.hub.forwards.length, 1);
});

test('E5-1/E5-2: the texts that named deleted verbs name what replaces them', T, async (t) => {
  const h = await host(t);
  const res = await h.call('POST', '/profiles', user(''), { profile: 'nofile' });
  assert.equal(res.status, 404);
  assert.equal(
    JSON.parse(res.text).detail,
    `unknown profile "nofile": no Cell file ${join(h.conf, 'cli-nofile.toml')} exists — write it (or add the Cell in the workstation's settings) first`,
  );
  h.def.core.effectiveKey = '';
  const refused = await h.call('GET', '/aihub/api/v1/work-items', user(''));
  assert.equal(refused.status, 409);
  assert.equal(
    JSON.parse(refused.text).detail,
    `Cell "default" refuses AIHub business: api_key is not set in ${h.hostPath} — this Cell holds no AIHub credential; set one with \`pf config set api_key\` (stdin)`,
  );
});
