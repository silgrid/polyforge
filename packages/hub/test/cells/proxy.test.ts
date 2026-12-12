// proxy (polyforge#286 dev.29 E5): the Go data-plane proxy tests reproduced against src/cells/proxy.ts through E0's
// Router (and, where Go drove the real Host socket, through listenStation). Go: internal/polyforge/daemon/
// proxy_test.go, w286_proxy_gzip_test.go, w359_proxy_escaped_test.go, w359_proxy_slug_repro_test.go,
// c5_exclusive_create_test.go. Where Go hit an httptest hub through the real aihubclient, the Cell holds the real
// pf-core AihubClient (realHub) against a node:http hub on 127.0.0.1 (run in a network namespace: tools/netns-run.sh).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GoRawJSON } from '../../../kernel/src/index.ts';
import { decode, go } from '../../../contract/index.ts';
import { laneDirs, userLanesRoot } from '@polyforge/pf-core/workflow';
import { newProxyClient } from '../../../../apps/pf/src/transport/index.ts';
import { Router } from '../../../../apps/station/src/routes/index.ts';
import { exclusiveCreate, laneExclusive, registerHubs } from '../../src/cells/index.ts';
import { Plan, configOf, realHub, tempDir, testHubContext, testHost, writeLane } from './harness.ts';
import { cellsHost, deadHubURL, recordingHub, sessionStamp, stationSocket, udsCall } from './helpers-b.ts';

const T = { timeout: 30_000 };
const rawFields = go.map(go.raw);
/** Go json.Unmarshal into map[string]json.RawMessage. */
const fieldsOf = (body: string) => decode(rawFields, body) as Record<string, GoRawJSON>;
const rawText = (v: GoRawJSON | undefined) => (v === undefined ? undefined : v.text);

test('Go TestProxyForwardsThroughTheRoutedCell: the named Cell\'s Hub and credential, an unreachable Hub is DAEMON-503 and degrades only that Cell, /api/v1/ only', T, async (t) => {
  const h = cellsHost(t, [
    { profile: 'default', machineID: 'm-def' },
    { profile: 'alpha', machineID: 'm-alpha' },
  ]);
  const alphaHub = await recordingHub(t, (r) => ({ status: 418, headers: { 'content-type': 'application/json' }, body: `{"echo":${r.body.toString('utf8')}}` }));
  const dead = await deadHubURL();
  h.hub('alpha').core.ports.hub = realHub(alphaHub.url, 'alpha-key');
  h.hub('default').core.ports.hub = realHub(dead, 'def-key');
  // the caller's own Authorization never reaches the Hub (TS: a user-face request carries none — a bearer is an
  // agent's token, refused by E0's guard — so the header is dropped by the Router before the handler)
  const leak = { Authorization: 'Bearer client-must-not-leak' };

  let r = await h.call('alpha', 'POST', '/aihub/api/v1/projects?x=1', '{"name":"p"}', leak);
  assert.equal(r.status, 418);
  assert.equal(r.text, '{"echo":{"name":"p"}}');
  assert.equal(alphaHub.seen.length, 1);
  assert.equal(alphaHub.seen[0]!.headers.authorization, 'Bearer alpha-key');
  assert.equal(alphaHub.seen[0]!.uri, '/api/v1/projects?x=1');

  r = await h.call('', 'GET', '/aihub/api/v1/projects');
  assert.equal(r.status, 503, r.text);
  assert.ok(r.text.includes('DAEMON-503') && r.text.includes('Cell \\"default\\"'), r.text);
  assert.match(JSON.parse(r.text).detail, /nothing was retried; other Cells are unaffected$/);
  r = await h.call('', 'POST', '/aihub/api/v1/projects', '{}');
  assert.ok(r.text.includes('outcome of this side-effecting request is unknown'), r.text);

  const profiles = JSON.parse((await h.call('', 'GET', '/profiles')).text) as { profiles: { profile: string; state: string; reason: string }[] };
  const row = (p: string) => profiles.profiles.find((x) => x.profile === p)!;
  assert.equal(row('default').state, 'degraded');
  assert.match(row('default').reason, /unreachable/);
  assert.equal(row('alpha').state, 'serving', JSON.stringify(row('alpha')));

  assert.equal((await h.call('alpha', 'GET', '/aihub/web/index.html')).status, 400, 'a non-/api/v1/ path is not forwarded');
  const ghost = await h.call('ghost', 'GET', '/aihub/api/v1/projects');
  assert.equal(ghost.status, 404);
  assert.ok(ghost.text.includes('cli-ghost.toml'), ghost.text);
  assert.equal(alphaHub.seen.length, 1, 'nothing else reached alpha\'s Hub');
});

test('Go TestW107SessionWriterStamp: a session memory create is stamped with the ROUTED Cell\'s writer (E1\'s stamp wired), the rest relays; a non-object body is DAEMON-400 and never forwarded', T, async (t) => {
  const h = cellsHost(
    t,
    [
      { profile: 'default', machineID: 'm-def' },
      { profile: 'alpha', machineID: 'm-alpha' },
    ],
    sessionStamp,
  );
  const hub = await recordingHub(t, () => ({ status: 200, headers: { 'content-type': 'application/json' }, body: '{"id":"mem_x"}' }));
  for (const p of ['alpha', 'default']) h.hub(p).core.ports.hub = realHub(hub.url, `${p}-key`);
  const served = (i: number) => fieldsOf(hub.seen[i]!.body.toString('utf8'));
  const kind = (f: Record<string, GoRawJSON>) => decode(go.string, rawText(f['writer_kind'])!);
  const details = (f: Record<string, GoRawJSON>) => JSON.parse(rawText(f['writer_details'])!) as Record<string, unknown>;

  const forged =
    '{"project":"proj","type":"experience.debug","content":"c","tags":["x"],' +
    '"n":12345678901234567890,"writer_kind":"step",' +
    '"writer_details":{"work_item":"wi_fake","step":"build","attempt":9,"model":"fake"}}';
  let r = await h.call('alpha', 'POST', '/aihub/api/v1/memories', forged);
  assert.equal(r.status, 200);
  assert.ok(r.text.includes('"id":"mem_x"'), r.text);
  assert.equal(hub.seen[0]!.headers.authorization, 'Bearer alpha-key');
  assert.equal(hub.seen[0]!.uri, '/api/v1/memories');
  let f = served(0);
  assert.equal(kind(f), 'session', 'the forged kind is overridden');
  assert.deepEqual(details(f), { machine: 'm-alpha', cell: 'alpha' });
  assert.equal(rawText(f['project']), '"proj"');
  assert.equal(rawText(f['type']), '"experience.debug"');
  assert.equal(rawText(f['content']), '"c"');
  assert.equal(rawText(f['tags']), '["x"]');
  assert.equal(rawText(f['n']), '12345678901234567890', 'a number beyond float64 rides byte for byte');
  assert.equal(f['exclusive'], undefined, 'the stamp touches no unrelated field');

  r = await h.call('', 'POST', '/aihub/api/v1/memories', '{"project":"proj","type":"fact.note","content":"c2"}');
  assert.equal(r.status, 200);
  f = served(1);
  assert.equal(kind(f), 'session');
  assert.deepEqual(details(f), { machine: 'm-def', cell: 'default' }, 'the stamp follows the routing');

  r = await h.call('alpha', 'POST', '/aihub/api/v1/memories?foo=1', '{"project":"proj","type":"fact.note","content":"c3"}');
  assert.equal(r.status, 200);
  assert.equal(kind(served(2)), 'session', 'a query does not dodge the stamp');
  assert.equal(hub.seen[2]!.uri, '/api/v1/memories?foo=1', 'the query rides unaltered');
  r = await h.call('alpha', 'POST', '/aihub/api/v1/m%65mories', '{"project":"proj","type":"fact.note","content":"c4"}');
  assert.equal(r.status, 200);
  assert.equal(kind(served(3)), 'session', 'the escaped alias does not dodge the stamp');
  assert.equal(hub.seen[3]!.uri, '/api/v1/m%65mories', 'the escaped path is forwarded as sent');

  let before = hub.seen.length;
  for (const c of [
    { method: 'POST', path: '/api/v1/work-items', body: '{"project":"proj","bundle_name":"develop","goal":"g"}' },
    { method: 'GET', path: '/api/v1/memories', body: '{"never":"parsed"}' },
    { method: 'POST', path: '/api/v1/memories/mem_x/redact', body: '{"writer_kind":"step"}' },
  ]) {
    r = await h.call('alpha', c.method, '/aihub' + c.path, c.body);
    assert.equal(r.status, 200, `${c.method} ${c.path}: ${r.text}`);
  }
  for (const s of hub.seen.slice(before)) {
    const b = s.body.toString('utf8');
    assert.ok(b === '{"never":"parsed"}' || !b.includes('"writer_kind":"session"'), `${s.uri} was stamped: ${b}`);
  }
  // a work-item create is the station's to stamp (source ai), its other fields kept
  assert.equal(hub.seen[before]!.body.toString('utf8'), '{"bundle_name":"develop","goal":"g","project":"proj","source":"ai"}');
  assert.equal(hub.seen[before + 2]!.body.toString('utf8'), '{"writer_kind":"step"}');

  for (const body of ['nope{', '[1,2]', 'null', '']) {
    before = hub.seen.length;
    r = await h.call('alpha', 'POST', '/aihub/api/v1/memories', body);
    assert.equal(r.status, 400, `body ${JSON.stringify(body)}: ${r.text}`);
    assert.ok(r.text.includes('DAEMON-400'), r.text);
    assert.equal(hub.seen.length, before, `body ${JSON.stringify(body)} was forwarded`);
  }
});

test('Go TestW286ProxyRelaysCompressedListPlain: the Cell\'s client asks for gzip, the Hub compresses, the station relays it plain over its socket and never compresses its own answer', T, async (t) => {
  const content = 'a ticket body line that repeats\n'.repeat(300);
  const items = Array.from({ length: 5 }, (_, i) => ({ id: `wi_${i}`, slug: `workbench#${i + 1}`, project: 'workbench', goal: 'w286 list', content }));
  const wire: string[] = [];
  const hub = await recordingHub(t, (r) => {
    const path = r.uri.split('?')[0]!;
    let json: string;
    if (path === '/api/v1/work-items') json = JSON.stringify({ items, total: 5 });
    else if (path === '/api/v1/work-items/summary') {
      json = JSON.stringify({ items: items.map(({ content: c, ...rest }) => ({ ...rest, content_facts: { bytes: c.length } })), total: 5 });
    } else return { status: 404, headers: { 'content-type': 'application/json' }, body: '{"code":"CORE-404","detail":"no route"}' };
    const ae = String(r.headers['accept-encoding'] ?? '');
    const gz = /\bgzip\b/.test(ae);
    wire.push(`${path} ae=${ae} ce=${gz ? 'gzip' : ''}`);
    return { status: 200, headers: { 'content-type': 'application/json', ...(gz ? { 'content-encoding': 'gzip' } : {}) }, body: gz ? gzipSync(json) : json };
  });
  const find = (p: string) => [...wire].reverse().find((l) => l.startsWith(p + ' ')) ?? '';
  const h = cellsHost(t, [{ profile: 'default', machineID: 'm-w359' }]);
  h.hub('default').core.ports.hub = realHub(hub.url, 'k-default');
  const sock = await stationSocket(t, h.router);

  const full = await udsCall(sock, 'GET', '/aihub/api/v1/work-items?project=workbench');
  assert.equal(full.status, 200, full.body.toString());
  const list = JSON.parse(full.body.toString('utf8')) as { items: { content?: string }[] };
  assert.equal(list.items.length, 5);
  assert.equal(list.items[0]!.content, content);
  assert.ok(find('/api/v1/work-items').includes('ae=gzip') && find('/api/v1/work-items').endsWith('ce=gzip'), find('/api/v1/work-items'));

  const sum = await udsCall(sock, 'GET', '/aihub/api/v1/work-items/summary?project=workbench');
  const text = sum.body.toString('utf8');
  assert.equal(sum.status, 200);
  assert.ok(!text.includes('"content":') && !text.includes('a ticket body line') && text.includes('"content_facts"') && text.includes('"total":5'), text.slice(0, 400));
  assert.ok(find('/api/v1/work-items/summary').includes('ae=gzip'), find('/api/v1/work-items/summary'));

  // the socket side: a client asking the station for gzip itself gets the plain body
  const raw = await udsCall(sock, 'GET', '/aihub/api/v1/work-items?project=workbench', { 'Accept-Encoding': 'gzip' });
  assert.equal(raw.status, 200);
  assert.equal(raw.headers['content-encoding'], undefined, JSON.stringify(raw.headers));
  assert.doesNotThrow(() => JSON.parse(raw.body.toString('utf8')));
  assert.ok(raw.body.toString('utf8').includes('a ticket body line'));
});

test('Go TestW359ProxyForwardsEscapedPath: the forwarder gets the escaped business path, decoded nowhere', T, async (t) => {
  const cases = [
    { method: 'GET', target: '/aihub/api/v1/work-items/workbench%231', want: 'GET /api/v1/work-items/workbench%231' },
    { method: 'POST', target: '/aihub/api/v1/work-items/workbench%231/comments', want: 'POST /api/v1/work-items/workbench%231/comments' },
    { method: 'GET', target: '/aihub/api/v1/projects/a%3Fb/ready-queue?status=queued', want: 'GET /api/v1/projects/a%3Fb/ready-queue?status=queued' },
    { method: 'GET', target: '/aihub/api/v1/projects/a%2Fb/ready-queue', want: 'GET /api/v1/projects/a%2Fb/ready-queue' },
    { method: 'GET', target: '/aihub/api/v1/projects/a%25b/ready-queue', want: 'GET /api/v1/projects/a%25b/ready-queue' },
  ];
  for (const c of cases) {
    await t.test(c.target, async (st) => {
      const h = testHost(st);
      // Go: Server deliberately invalid — missingCredential answers "" and the test drives forwarding only
      const tc = testHubContext({ profile: 'default', dataDir: join(h.data, 'cells', 'default'), server: '://invalid', file: configOf('api_key = "k"\n') });
      h.reg.install({ profile: 'default', file: h.hostPath, hub: tc.hubRef, invalid: '', removed: false });
      const router = new Router({ hubs: h.reg });
      registerHubs(router, { registry: h.reg, stampSessionWriter: null });
      const res = await router.dispatch({ method: c.method, path: c.target }, { kind: 'user', profile: '' });
      assert.equal(res.status, 200, Buffer.from(res.body).toString());
      assert.deepEqual(
        tc.hub.forwards.map((f) => `${f.method} ${f.pathQuery}`),
        [c.want],
      );
    });
  }
});

test('Go TestW359ProxySlugKeepsTheHash: a "<project>#<seq>" slug reaches the same record as its id through the station socket, read and write', T, async (t) => {
  const goal = 'w359 repro: address the work item by its slug';
  const wi = { id: 'wi_w359', slug: 'workbench#1', project: 'workbench', goal, status: 'queued' };
  const comments: { on: string; body: string }[] = [];
  // a Hub that decodes one path segment (the one place that does) and resolves an id or a slug
  const hub = await recordingHub(t, (r) => {
    const json = { 'content-type': 'application/json' };
    const path = r.uri.split('?')[0]!;
    const m = /^\/api\/v1\/work-items\/([^/]+)(\/comments)?$/.exec(path);
    if (m === null) return { status: 405, headers: { 'content-type': 'text/plain' }, body: 'Method Not Allowed\n' };
    const ref = decodeURIComponent(m[1]!);
    if (ref !== wi.id && ref !== wi.slug) return { status: 404, headers: json, body: JSON.stringify({ code: 'CORE-404', detail: `work item ${ref}` }) };
    if (m[2] === undefined && r.method === 'GET') return { status: 200, headers: json, body: JSON.stringify(wi) };
    if (m[2] !== undefined && r.method === 'POST') {
      const body = (JSON.parse(r.body.toString('utf8')) as { body: string }).body;
      comments.push({ on: wi.id, body });
      return { status: 201, headers: json, body: JSON.stringify({ id: 'cm_1', work_item_id: wi.id, body }) };
    }
    return { status: 405, headers: { 'content-type': 'text/plain' }, body: 'Method Not Allowed\n' };
  });
  const h = cellsHost(t, [{ profile: 'default', machineID: 'm-w359' }]);
  h.hub('default').core.ports.hub = realHub(hub.url, 'k-default');
  const sock = await stationSocket(t, h.router);
  // the CLI's business client (Go newProxyClient): an AihubClient at the /aihub proxy over the station socket
  const cli = newProxyClient(sock, '');
  const pct = wi.slug.replace('#', '%23');

  assert.equal((await cli.getWorkItem(wi.id)).goal, goal, 'control: the id spelling');
  assert.equal((await cli.getWorkItem(pct)).goal, goal, 'control: the pre-encoded spelling');
  assert.equal((await cli.getWorkItem(wi.slug)).goal, goal, 'the slug spelling (read)');
  const body = 'w359 repro: comment written through the slug';
  const answer = await cli.addComment(wi.slug, { body });
  assert.ok(answer !== null && answer.toString('utf8').includes(body));
  assert.deepEqual(comments, [{ on: wi.id, body }], 'the slug-addressed comment is on the work item');
  const lines = hub.seen.map((s) => `${s.method} ${s.uri}`);
  t.diagnostic(`the hub received:\n  ${lines.join('\n  ')}`);
  assert.deepEqual(lines, [
    'GET /api/v1/work-items/wi_w359',
    'GET /api/v1/work-items/workbench%231',
    'GET /api/v1/work-items/workbench%231',
    'POST /api/v1/work-items/workbench%231/comments',
  ]);
});

/** Go c5LaneSet: built-in gate (exclusive) and build (not), a workspace mapping proj whose user lane mine is exclusive. */
function c5LaneSet(t: Parameters<typeof tempDir>[0]) {
  const builtin = tempDir(t, 'e5b-lanes-');
  const ws = tempDir(t, 'e5b-ws-');
  writeLane(builtin, 'gate', 'exclusive: true\nsteps:\n  - { id: check }\n');
  writeLane(builtin, 'build', 'exclusive: false\nsteps:\n  - { id: work }\n');
  writeLane(userLanesRoot(ws), 'mine', 'exclusive: true\nsteps:\n  - { id: work }\n');
  const tc = testHubContext({ dataDir: tempDir(t), workflowsDir: builtin });
  tc.core.ports.live.setMapping(Plan.build([{ workspace: ws, projects: ['proj'] }]));
  return { builtin, ws, core: tc.core };
}

test('Go TestC5ExclusiveCreateOnTheDeclaredLane: a create on a lane declaring exclusive: true gains "exclusive": true; everything else is forwarded as sent', T, (t) => {
  const { core } = c5LaneSet(t);
  const out = (method: string, path: string, body: string) => Buffer.from(exclusiveCreate(core, method, path, Buffer.from(body))).toString('utf8');
  for (const body of [
    '{"project":"proj","goal":"g","bundle_name":"gate"}',
    '{"project":"other","goal":"g","bundle_name":"gate","exclusive":false}',
    '{"project":"proj","goal":"g","bundle_name":"mine"}',
  ]) {
    const got = out('POST', '/api/v1/work-items', body);
    assert.equal((JSON.parse(got) as { exclusive?: unknown }).exclusive, true, `${body} → ${got}`);
  }
  const kept = JSON.parse(out('POST', '/api/v1/work-items', '{"project":"proj","goal":"g","content":"x","labels":["a"],"bundle_name":"gate","after":["p#1"]}')) as Record<string, unknown>;
  assert.equal(kept['goal'], 'g');
  assert.equal(kept['content'], 'x');
  assert.equal(kept['bundle_name'], 'gate');
  assert.equal((kept['labels'] as unknown[]).length, 1);
  assert.equal((kept['after'] as unknown[]).length, 1);
  assert.equal(Object.keys(kept).length, 7, JSON.stringify(kept));
  for (const c of [
    { method: 'POST', path: '/api/v1/work-items', body: '{"project":"proj","goal":"g","bundle_name":"build"}' },
    { method: 'POST', path: '/api/v1/work-items', body: '{"project":"other","goal":"g","bundle_name":"mine"}' },
    { method: 'POST', path: '/api/v1/work-items', body: '{"project":"proj","goal":"g","bundle_name":"ghost"}' },
    { method: 'POST', path: '/api/v1/work-items', body: '{"project":"proj","goal":"g"}' },
    { method: 'POST', path: '/api/v1/work-items', body: '{"project":"proj","goal":"g","bundle_name":null}' },
    { method: 'POST', path: '/api/v1/work-items', body: '[{"project":"proj","bundle_name":"gate"}]' },
    { method: 'POST', path: '/api/v1/work-items', body: '{"project":"proj","bundle_name":"gate"' },
    { method: 'PATCH', path: '/api/v1/work-items', body: '{"project":"proj","goal":"g","bundle_name":"gate"}' },
    { method: 'POST', path: '/api/v1/work-items/wi_a', body: '{"project":"proj","bundle_name":"gate"}' },
    { method: 'POST', path: '/api/v1/work-items?x=1', body: '{"project":"proj","goal":"g","bundle_name":"gate"}' },
  ]) {
    assert.equal(out(c.method, c.path, c.body), c.body, `${c.method} ${c.path} ${c.body} is forwarded as sent`);
  }
  const bare = testHubContext({ dataDir: tempDir(t) }).core; // Go (&Daemon{}): no workflows dir, no lane set
  const body = '{"project":"proj","bundle_name":"gate"}';
  assert.equal(Buffer.from(exclusiveCreate(bare, 'POST', '/api/v1/work-items', Buffer.from(body))).toString('utf8'), body);
});

test('Go TestC5NoShippedLaneIsExclusive: none of the five development lanes declares exclusive: true', T, (t) => {
  // integrate batches run one at a time per target branch, which the batch's collect step enforces; a per-project
  // exclusive would forbid two branches' batches side by side
  const shipped = fileURLToPath(new URL('../../../../workflows', import.meta.url));
  const { core } = testHubContext({ dataDir: tempDir(t), workflowsDir: shipped });
  for (const name of ['develop', 'epic', 'integrate', 'micro', 'release']) {
    assert.ok(laneDirs(shipped).some((d) => d.endsWith('/' + name)), name);
    assert.equal(laneExclusive(core, 'p', name), false, `the shipped lane ${name} declares exclusive`);
  }
});

test('Go TestC5ProxyForwardsTheCreateExclusive: through the proxy the Hub gets the exclusive lane\'s create with "exclusive": true, another lane\'s byte for byte; its refusal comes back unchanged', T, async (t) => {
  const { builtin } = c5LaneSet(t);
  const refusal = '{"code":"CORE-409","detail":"p#8 (queued) of project proj is still open on bundle gate: one at a time","extra":{"reason":"OPEN_ON_BUNDLE"}}';
  const hub = await recordingHub(t, () => ({ status: 409, headers: { 'content-type': 'application/json' }, body: refusal }));
  const h = cellsHost(t, [{ profile: 'default', machineID: 'm-def', workflowsDir: builtin }]);
  h.hub('default').core.ports.hub = realHub(hub.url, 'def-key');
  const post = (body: string) => h.call('', 'POST', '/aihub/api/v1/work-items', body, { 'Content-Type': 'application/json' });
  const r = await post('{"project":"proj","goal":"g","bundle_name":"gate"}');
  assert.equal(r.status, 409);
  assert.equal(r.text, refusal, 'the Hub\'s refusal comes back unchanged');
  await post('{"project":"proj","goal":"g","bundle_name":"build"}');
  const got = hub.seen.map((s) => s.body.toString('utf8'));
  assert.equal(got.length, 2);
  assert.ok(got[0]!.includes('"exclusive":true'), got[0]);
  assert.equal(got[1], '{"bundle_name":"build","goal":"g","project":"proj","source":"ai"}', 'another lane: only the source stamp');
  assert.equal(hub.seen[0]!.headers['content-type'], 'application/json');
});
