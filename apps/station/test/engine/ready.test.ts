import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createEngine, parseEngineArgs } from '../../src/engine/index.ts';
import { headless } from './headless.ts';
import { writeProjectSettings } from '../../../../test/fixtures/project-settings.ts';
import { recordingHub } from '../../../../test/ts/hub.mts';

test('the schedule files ready on a lane its own project declares, under one key; a butler files drafts of its own project only', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ready-project-'));
  const config = join(root, 'config.toml'), bare = join(root, 'bare');
  const conf = join(root, 'ws', '.repo', 'app', '.polyforge');
  await mkdir(conf, { recursive: true });
  await mkdir(bare);
  await writeFile(join(conf, 'butler.conf'), 'ready_lanes=integrate\n');
  const writes: Record<string, unknown>[] = [];
  const rule = { lane: 'integrate', goal: 'batch', count: ['echo', '{"count":3,"key":"head"}'], min: 3, every_minutes: 1 };
  const hub = await recordingHub(t, ({ method, uri, body }) => {
    if (uri === '/api/v1/me') return { status: 200, body: JSON.stringify({ display_name: 'owner', primary_machine_id: 'm-here' }) };
    if (method === 'POST' && uri === '/api/v1/work-items') {
      writes.push(JSON.parse(body.toString()));
      return { status: 201, body: '{"id":"wi_new","slug":"demo#1"}' };
    }
    if (uri === '/api/v1/projects/demo') return { status: 200, body: '{"repos":[{"name":"app"}]}' };
    if (uri === '/api/v1/projects/beside') return { status: 200, body: '{"repos":[{"name":"site"}]}' };
    return { status: 200, body: '{}' };
  });
  await writeFile(config, `[hub.default]\nserver = "${hub.url}"\n[workspace."${join(root, 'ws')}"]\nname = "ws"\nproject.demo.hub = "default"\nproject.beside.hub = "default"\n` +
    `[workspace."${bare}"]\nname = "bare"\nproject.other.hub = "default"\n`, { mode: 0o600 });
  for (const project of ['demo', 'beside', 'other']) writeProjectSettings(config, 'default', project, { butler: { file: [rule] } });
  const launch = parseEngineArgs(['--config', config, '--server', hub.url, '--api-key', 'fixture', '--socket', join(root, 'station.sock'),
    '--machine-id', 'm-here', '--data-dir', join(root, 'data'), '--workflows-dir', join(import.meta.dirname, '../../../../workflows'), '--heartbeat-every', '0']);
  const logs: string[] = [];
  const opts = { cwd: root, home: root, env: { HOME: root, PATH: process.env.PATH }, log: (line: string) => logs.push(line) };
  const engine = await createEngine(launch, opts, headless(launch, opts));
  t.after(async () => { await engine.shutdown('test'); await rm(root, { recursive: true, force: true }); });
  await engine.start();
  assert.deepEqual(writes, [{ project: 'demo', goal: 'batch', bundle_name: 'integrate', status: 'ready', source: 'butler', idempotency_key: 'butler:integrate:head' }]);
  for (const project of ['beside', 'other']) {
    assert.ok(logs.some(line => line.includes(`default/${project}: `) && line.includes('Cannot file ready')), logs.join('\n'));
  }
});
