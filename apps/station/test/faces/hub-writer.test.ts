import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { decode, go } from '@polyforge/contract/host';
import type { GoRawJSON } from '@polyforge/kernel';
import { createEngine, parseEngineArgs } from '../../src/engine/index.ts';
import { recordingHub } from '../../../../test/ts/hub.mts';

const T = { timeout: 30_000 };
const rawFields = go.map(go.raw);
const fieldsOf = (body: string) => decode(rawFields, body) as Record<string, GoRawJSON>;
const rawText = (v: GoRawJSON | undefined) => (v === undefined ? undefined : v.text);

test('a session memory create is stamped with the ROUTED Cell\'s writer, the rest relays; a non-object body is DAEMON-400 and never forwarded', T, async (t) => {
  const hub = await recordingHub(t, () => ({ status: 200, headers: { 'content-type': 'application/json' }, body: '{"id":"mem_x"}' }));
  const root = await mkdtemp(join(tmpdir(), 'writer-'));
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  const config = join(root, 'config.toml');
  await writeFile(config, `[hub.default]
server = "http://127.0.0.1:9"
[hub.alpha]
server = "${hub.url}"
api_key = "alpha-key"
machine_id = "m-alpha"
[workspace."${workspace}"]
name = "fixture"
[workspace."${workspace}".project.fixture]
hub = "default"
`, { mode: 0o600 });
  const launch = parseEngineArgs(['--config', config, '--data-dir', join(root, 'data'), '--socket', join(root, 'station.sock'),
    '--server', hub.url, '--api-key', 'default-key', '--machine-id', 'm-def', '--heartbeat-every', '0',
    '--workflows-dir', join(import.meta.dirname, '../../../../workflows'), '--pi-bin', join(root, 'pi'), '--claude-bin', join(root, 'claude')]);
  const env = { HOME: root, XDG_CONFIG_HOME: root, PATH: process.env.PATH ?? '' };
  const engine = await createEngine(launch, { env, home: root, cwd: root, log: () => {} });
  t.after(async () => {
    await engine.shutdown('test');
    await rm(root, { recursive: true, force: true });
  });
  async function call(profile: string, method: string, path: string, body: string) {
    const res = await engine.router.dispatch({ method, path, body: Buffer.from(body) }, { kind: 'user', profile });
    return { status: res.status, text: Buffer.from(res.body).toString('utf8') };
  }
  const served = (i: number) => fieldsOf(hub.seen[i]!.body.toString('utf8'));
  const kind = (f: Record<string, GoRawJSON>) => decode(go.string, rawText(f['writer_kind'])!);
  const details = (f: Record<string, GoRawJSON>) => JSON.parse(rawText(f['writer_details'])!) as Record<string, unknown>;

  const forged =
    '{"project":"proj","type":"experience.debug","content":"c","tags":["x"],' +
    '"n":12345678901234567890,"writer_kind":"step",' +
    '"writer_details":{"work_item":"wi_fake","step":"build","attempt":9,"model":"fake"}}';
  let r = await call('alpha', 'POST', '/aihub/api/v1/memories', forged);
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

  r = await call('', 'POST', '/aihub/api/v1/memories', '{"project":"proj","type":"fact.note","content":"c2"}');
  assert.equal(r.status, 200);
  f = served(1);
  assert.equal(kind(f), 'session');
  assert.deepEqual(details(f), { machine: 'm-def', cell: 'default' }, 'the stamp follows the routing');

  r = await call('alpha', 'POST', '/aihub/api/v1/memories?foo=1', '{"project":"proj","type":"fact.note","content":"c3"}');
  assert.equal(r.status, 200);
  assert.equal(kind(served(2)), 'session', 'a query does not dodge the stamp');
  assert.equal(hub.seen[2]!.uri, '/api/v1/memories?foo=1', 'the query rides unaltered');
  r = await call('alpha', 'POST', '/aihub/api/v1/m%65mories', '{"project":"proj","type":"fact.note","content":"c4"}');
  assert.equal(r.status, 200);
  assert.equal(kind(served(3)), 'session', 'the escaped alias does not dodge the stamp');
  assert.equal(hub.seen[3]!.uri, '/api/v1/m%65mories', 'the escaped path is forwarded as sent');

  let before = hub.seen.length;
  for (const c of [
    { method: 'POST', path: '/api/v1/work-items', body: '{"project":"proj","bundle_name":"develop","goal":"g"}' },
    { method: 'GET', path: '/api/v1/memories', body: '{"never":"parsed"}' },
    { method: 'POST', path: '/api/v1/memories/mem_x/redact', body: '{"writer_kind":"step"}' },
  ]) {
    r = await call('alpha', c.method, '/aihub' + c.path, c.body);
    assert.equal(r.status, 200, `${c.method} ${c.path}: ${r.text}`);
  }
  for (const s of hub.seen.slice(before)) {
    const b = s.body.toString('utf8');
    assert.ok(b === '{"never":"parsed"}' || !b.includes('"writer_kind":"session"'), `${s.uri} was stamped: ${b}`);
  }
  assert.equal(hub.seen[before]!.body.toString('utf8'), '{"bundle_name":"develop","goal":"g","project":"proj","source":"ai"}');
  assert.equal(hub.seen[before + 2]!.body.toString('utf8'), '{"writer_kind":"step"}');

  const prior = hub.seen.length;
  const memory = await call('', 'POST', '/aihub/api/v1/memories', '{"type":"session","writer_kind":"me"}');
  assert.equal(memory.status, 200, memory.text);
  assert.equal(hub.seen.length, prior + 1);
  assert.deepEqual(JSON.parse(hub.seen[prior]!.body.toString()), {
    type: 'session', writer_kind: 'session', writer_details: { cell: 'default', machine: 'm-def' },
  });
  const broken = await call('', 'POST', '/aihub/api/v1/memories', '[1]');
  assert.equal(broken.status, 400, 'a body that cannot be stamped is refused, never forwarded');
  assert.equal(hub.seen.length, prior + 1);

  for (const body of ['nope{', '[1,2]', 'null', '']) {
    before = hub.seen.length;
    r = await call('alpha', 'POST', '/aihub/api/v1/memories', body);
    assert.equal(r.status, 400, `body ${JSON.stringify(body)}: ${r.text}`);
    assert.ok(r.text.includes('DAEMON-400'), r.text);
    assert.equal(hub.seen.length, before, `body ${JSON.stringify(body)} was forwarded`);
  }
});
