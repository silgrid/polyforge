// body.test.ts — one request-body decode for every route (polyforge#286 dev.30 M6): the analysis routes, the Cell
// routes and both layers of POST /ops/config answer a malformed body the same way — DAEMON-400 "body: " + Go's
// UnmarshalTypeError text — read the same 8 MiB, and a JSON null is the zero body.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PfError } from '@polyforge/kernel';
import { addProfileRoute } from '@polyforge/hub/host';
import type { HubsDeps } from '@polyforge/hub/host';
import type { HubEngine } from '@polyforge/hub/host';
import { opsConfigRoute, type HostView } from '../../src/engine/status.ts';
import type { RouteRequest } from '@polyforge/contract/host';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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

/** A Cell whose switch and slots only answer (the max-only body touches nothing else). */
const fakeCell = { modes: { pulling: () => false }, q: { setMaxConcurrent: () => {}, maxConcurrent: () => 2 } } as unknown as HubEngine;
const view = { registry: { resolve: () => 'alpha' }, hubOf: () => fakeCell, connection: () => ({ projects: { autoStart: () => false }, setMax: () => {}, max: () => 2 }) } as unknown as HostView;

test('POST /ops/config: one Cell\'s request (a named profile) reads the same 8 MiB as the Host\'s', T, async () => {
  const big = JSON.stringify({ max: 2, pad: 'x'.repeat(3 << 19) }); // 1.5 MiB
  assert.deepEqual(answer(await opsConfigRoute(view)(request(big, 'alpha'))), { status: 200, json: { auto: false, max: 2 } });
});

test('POST /ops/config: a Cell\'s and the Host\'s request refuse a wrong-kind body with the same "body: " detail', T, async () => {
  const want = { status: 400, json: { code: 'DAEMON-400', detail: 'body: json: cannot unmarshal string into Go struct field opsConfigRequest.max of type int' } };
  assert.deepEqual(answer(await opsConfigRoute(view)(request('{"max":"two"}', 'alpha'))), want);
  // the Host's lets the refusal through to the Router, which answers it as the envelope above
  await assert.rejects(opsConfigRoute(view)(request('{"max":"two"}')), (e: unknown) => {
    assert.ok(e instanceof PfError);
    assert.deepEqual([e.code, e.detail], [want.json.code, want.json.detail]);
    return true;
  });
});

test('a hub route refuses a wrong-kind body with the contract decoder detail', T, async () => {
  await assert.rejects(addProfileRoute({} as HubsDeps)(request('{"profile":5}')), (e: unknown) => {
    assert.ok(e instanceof PfError);
    assert.deepEqual([e.code, e.detail], ['DAEMON-400', 'body: json: cannot unmarshal number into Go value of kind string']);
    return true;
  });
});

test('an analysis route: a wrong-kind body is DAEMON-400 with Go\'s text, a JSON null the zero body', T, async () => {
  const home = await mkdtemp(join(tmpdir(), 'analysis-body-'));
  const config = join(home, 'cli.toml');
  await writeFile(config, `[workspace."${home}"]\nprojects = ["demo"]\n`, { mode: 0o600 });
  const launch = parseEngineArgs(['--config', config, '--data-dir', join(home, 'data'), '--socket', join(home, 'station.sock'),
    '--machine-id', 'fixture', '--server', 'http://127.0.0.1:9', '--api-key', 'fixture', '--heartbeat-every', '0']);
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
