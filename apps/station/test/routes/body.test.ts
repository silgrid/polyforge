import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PfError } from '@polyforge/kernel';
import { addProfileRoute } from '@polyforge/hub/host';
import type { HubsDeps } from '@polyforge/hub/host';
import type { RouteRequest } from '@polyforge/contract/host';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEngine, parseEngineArgs } from '../../src/engine/index.ts';

const T = { timeout: 60_000 };

function request(body: string, profile = ''): RouteRequest {
  return {
    method: 'POST', path: '/', rawQuery: '', params: {}, headers: {}, body: Buffer.from(body),
    identity: { kind: 'user', profile }, hub: null, signal: new AbortController().signal,
  };
}

/** The answer's status and parsed envelope. */
function answer(r: { status: number; body?: Uint8Array | string }): { status: number; json: any } {
  return { status: r.status, json: JSON.parse(Buffer.from(r.body ?? '').toString('utf8')) };
}

test('a hub route refuses a wrong-kind body with the contract decoder detail', T, async () => {
  await assert.rejects(addProfileRoute({} as HubsDeps)(request('{"profile":5}')), (e: unknown) => {
    assert.ok(e instanceof PfError);
    assert.deepEqual([e.code, e.detail], ['DAEMON-400', 'body: json: cannot unmarshal number into Go value of kind string']);
    return true;
  });
});

test('an analysis route: a wrong-kind body is DAEMON-400 with Go\'s text, a JSON null the zero body', T, async () => {
  const home = await mkdtemp(join(tmpdir(), 'analysis-body-'));
  await mkdir(join(home, 'workflows'));
  const config = join(home, 'config.toml');
  await writeFile(config, `[hub.default]\nserver = "http://127.0.0.1:9"\n[workspace."${home}"]\nname = "demo"\n[workspace."${home}".project.demo]\nhub = "default"\n`, { mode: 0o600 });
  const launch = parseEngineArgs(['--config', config, '--workflows-dir', join(home, 'workflows'), '--data-dir', join(home, 'data'),
    '--socket', join(home, 'station.sock'), '--machine-id', 'fixture', '--server', 'http://127.0.0.1:9', '--api-key', 'fixture',
    '--heartbeat-every', '0']);
  const engine = await createEngine(launch, { home, cwd: home, env: { HOME: home, PATH: process.env.PATH }, log() {} });
  try {
    await engine.start();
    const post = async (body: string) => answer(await engine.router.dispatch({ method: 'POST', path: '/analysis/enqueue',
      body: Buffer.from(body) }, { kind: 'user', profile: '' }));
    const bad = await post('{"work_item_id":5}');
    assert.deepEqual([bad.status, bad.json], [400, { code: 'DAEMON-400', detail: 'body: json: cannot unmarshal number into Go struct field .work_item_id of type string' }]);
    const nul = await post('null');
    assert.deepEqual([nul.status, nul.json], [400, { code: 'DAEMON-400', detail: 'work_item_id is required' }]);
  } finally {
    await engine.shutdown('test');
    await rm(home, { recursive: true, force: true });
  }
});
