import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Identity } from '@polyforge/contract/host';
import { createEngine, parseEngineArgs } from '../../src/engine/index.ts';
import { recordingHub } from '../../../../test/ts/hub.mts';

test('the schedule files ready on a declared lane under one key; a butler files drafts of its own project only', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ready-project-'));
  const config = join(root, 'config.toml'), bare = join(root, 'bare');
  const conf = join(root, 'ws', '.repo', 'app', '.polyforge');
  await mkdir(conf, { recursive: true });
  await mkdir(bare);
  await writeFile(join(conf, 'butler.conf'), 'ready_lanes=integrate\n');
  const writes: Record<string, unknown>[] = [];
  const rule = { lane: 'integrate', goal: 'batch', count: ['echo', '{"count":3,"key":"head"}'], min: 3, every_minutes: 1 };
  const hub = await recordingHub(t, ({ method, uri, body }) => {
    const project = /^\/api\/v1\/projects\/([^/]+)$/.exec(uri)?.[1];
    if (project) return { status: 200, body: JSON.stringify({ id: project, name: project, status: 'active', settings_rev: 1, settings: { butler: { file: [rule] } } }) };
    if (uri === '/api/v1/me') return { status: 200, body: JSON.stringify({ display_name: 'owner', primary_machine_id: 'm-here' }) };
    if (method === 'POST' && uri === '/api/v1/work-items') {
      writes.push(JSON.parse(body.toString()));
      return { status: 201, body: '{"id":"wi_new","slug":"demo#1"}', headers: { 'x-pf-idempotency': 'created' } };
    }
    return { status: 200, body: '{}' };
  });
  await writeFile(config, `[hub.default]\nserver = "${hub.url}"\n[workspace."${join(root, 'ws')}"]\nname = "ws"\nproject.demo.hub = "default"\n` +
    `[workspace."${bare}"]\nname = "bare"\nproject.other.hub = "default"\n`, { mode: 0o600 });
  const launch = parseEngineArgs(['--config', config, '--server', hub.url, '--api-key', 'fixture', '--socket', join(root, 'station.sock'),
    '--machine-id', 'm-here', '--data-dir', join(root, 'data'), '--workflows-dir', join(import.meta.dirname, '../../../../workflows'), '--heartbeat-every', '0']);
  const logs: string[] = [];
  const engine = await createEngine(launch, { cwd: root, home: root, env: { HOME: root, PATH: process.env.PATH }, log: line => logs.push(line) });
  t.after(async () => { await engine.shutdown('test'); await rm(root, { recursive: true, force: true }); });
  await engine.start();
  assert.deepEqual(writes, [{ project: 'demo', goal: 'batch', bundle_name: 'integrate', status: 'ready', source: 'butler', idempotency_key: 'butler:integrate:head' }]);
  assert.ok(logs.some(line => /default\/other: .*Cannot file ready/.test(line)), logs.join('\n'));
  const actor: Identity = { kind: 'butler', claims: { kind: 'butler', cell: 'default', project: 'demo', wi: 'wi_a', step: '', round: 0, spawnN: 0 } };
  const draft = { project: 'demo', source: 'butler', goal: 'clean up' };
  const create = (changes: Record<string, unknown>, who: Identity = actor) =>
    engine.router.dispatch({ method: 'POST', path: '/aihub/api/v1/work-items', body: Buffer.from(JSON.stringify({ ...draft, ...changes })) }, who);
  assert.equal((await engine.router.dispatch({ method: 'GET', path: '/status' }, actor)).status, 403);
  const ready = await create({ status: 'ready', bundle_name: 'integrate', idempotency_key: 'batch:1' });
  assert.equal(ready.status, 403);
  assert.match(Buffer.from(ready.body).toString(), /files drafts only/);
  assert.equal((await create({ project: 'other' })).status, 403);
  assert.equal((await create({ source: 'ai' })).status, 403);
  assert.equal((await create({}, { kind: 'user', profile: 'default' })).status, 403);
  assert.equal(writes.length, 1);
  assert.equal((await create({})).status, 201);
  assert.equal(writes.length, 2);
});
