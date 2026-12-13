import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Identity } from '@polyforge/contract/host';
import { createEngine, parseEngineArgs } from '../../src/engine/index.ts';
import { recordingHub } from '../../../../test/ts/hub.mts';

test('ready filing uses the routed project, declared lanes and primary machine without exposing host status', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ready-project-'));
  const config = join(root, 'config.toml');
  const conf = join(root, '.repo', 'app', '.polyforge');
  await mkdir(conf, { recursive: true });
  let primary = 'm-here';
  const writes: Record<string, unknown>[] = [];
  const hub = await recordingHub(t, ({ method, uri, body }) => {
    if (uri === '/api/v1/me') return { status: 200, body: JSON.stringify({ display_name: 'owner', primary_machine_id: primary }) };
    if (method === 'POST' && uri === '/api/v1/work-items') writes.push(JSON.parse(body.toString()));
    return { status: 200, body: '{}' };
  });
  await writeFile(config, `[hub.default]\nserver = "${hub.url}"\n[workspace."${root}"]\nname = "ws"\nproject.demo.hub = "default"\nproject.other.hub = "default"\n`, { mode: 0o600 });
  const launch = parseEngineArgs(['--config', config, '--server', hub.url, '--api-key', 'fixture', '--socket', join(root, 'station.sock'),
    '--machine-id', 'm-here', '--data-dir', join(root, 'data'), '--workflows-dir', join(import.meta.dirname, '../../../../workflows'), '--heartbeat-every', '0']);
  const engine = await createEngine(launch, { cwd: root, home: root, env: { HOME: root, PATH: process.env.PATH }, log() {} });
  t.after(async () => { await engine.shutdown('test'); await rm(root, { recursive: true, force: true }); });
  await engine.start();
  const actor: Identity = { kind: 'butler', claims: { kind: 'butler', cell: 'default', project: 'demo', wi: '', step: '', round: 0, spawnN: 0 } };
  const ready = { project: 'demo', source: 'butler', goal: 'batch', status: 'ready', bundle_name: 'integrate', idempotency_key: 'batch:1' };
  async function create(changes: Record<string, unknown>, who: Identity = actor) {
    return engine.router.dispatch({ method: 'POST', path: '/aihub/api/v1/work-items', body: Buffer.from(JSON.stringify({ ...ready, ...changes })) }, who);
  }
  assert.equal((await engine.router.dispatch({ method: 'GET', path: '/status' }, actor)).status, 403);
  assert.match(Buffer.from((await create({})).body).toString(), /files ready no lane: no repository of demo declares ready_lanes=/);
  await writeFile(join(conf, 'butler.conf'), 'ready_lanes=integrate,rehearse\n');
  assert.equal((await create({ project: 'other' })).status, 403);
  assert.equal((await create({ source: 'ai' })).status, 403);
  assert.equal((await create({}, { kind: 'user', profile: 'default' })).status, 403);
  assert.match(JSON.parse(Buffer.from((await create({ idempotency_key: '  ' })).body).toString()).detail, /with --idem <key>/);
  assert.match(Buffer.from((await create({ bundle_name: 'develop' })).body).toString(), /files ready only on integrate, rehearse/);
  primary = 'm-other';
  assert.match(JSON.parse(Buffer.from((await create({})).body).toString()).detail, /this host \(m-here\) is not the primary host of owner \(m-other\)/);
  primary = '';
  assert.equal((await create({})).status, 403);
  assert.equal(writes.length, 0);
  primary = 'm-here';
  assert.equal((await create({})).status, 200);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].source, 'butler');
  assert.equal(writes[0].idempotency_key, ready.idempotency_key);
});
