import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createEngine, parseEngineArgs } from '../../src/engine/index.ts';
import { recordingHub } from '../../../../test/ts/hub.mts';

const T = { timeout: 30_000 };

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
  const send = async (profile: string, path: string, body: object) => {
    const res = await engine.router.dispatch({ method: 'POST', path: `/aihub${path}`, body: Buffer.from(JSON.stringify(body)) }, { kind: 'user', profile });
    return { status: res.status, text: Buffer.from(res.body).toString() };
  };
  const last = () => { const { uri, headers, body } = hub.seen.at(-1)!; return { uri, key: headers.authorization, body: JSON.parse(body.toString()) }; };
  const note = { project: 'proj', type: 'fact.note', content: 'c' };
  const forged = { ...note, writer_kind: 'step', writer_details: { work_item: 'wi_fake' } };
  const stamped = (cell: string, machine: string) => ({ ...note, writer_kind: 'session', writer_details: { cell, machine } });

  const made = await send('alpha', '/api/v1/memories', forged);
  assert.deepEqual([made.status, made.text], [200, '{"id":"mem_x"}']);
  assert.deepEqual(last(), { uri: '/api/v1/memories', key: 'Bearer alpha-key', body: stamped('alpha', 'm-alpha') });
  await send('', '/api/v1/memories', note);
  assert.deepEqual(last().body, stamped('default', 'm-def'), 'the stamp follows the routing');
  // Neither a query nor an escaped path dodges the stamp; both are forwarded as sent.
  for (const uri of ['/api/v1/memories?foo=1', '/api/v1/m%65mories']) {
    await send('alpha', uri, forged);
    assert.deepEqual(last(), { uri, key: 'Bearer alpha-key', body: stamped('alpha', 'm-alpha') });
  }
  // Nothing else is stamped.
  await send('alpha', '/api/v1/work-items', { project: 'proj', bundle_name: 'develop', goal: 'g' });
  assert.deepEqual(last().body, { project: 'proj', bundle_name: 'develop', goal: 'g', source: 'ai' });
  await send('alpha', '/api/v1/memories/mem_x/redact', { writer_kind: 'step' });
  assert.deepEqual(last().body, { writer_kind: 'step' });

  const before = hub.seen.length;
  const broken = await send('alpha', '/api/v1/memories', [1, 2]);
  assert.equal(broken.status, 400);
  assert.match(broken.text, /DAEMON-400/);
  assert.equal(hub.seen.length, before, 'a body that cannot be stamped is never forwarded');
});
