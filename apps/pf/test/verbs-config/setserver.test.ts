import { workCalls } from '../../src/shared/work.ts';
// setserver.test.ts — the Cell address change op (cellSetServer): the Host checks and registers the new address
// before the Cell's file names it, then applies the file; a refused apply puts the old address back.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AihubClient } from '@polyforge/hub';
import { hubSetServer } from '../../src/verbs/config/index.ts';
import { udsTransport } from '../../src/transport/index.ts';
import type { OpContext } from '../../src/kernel/op.ts';
import { fakeStation, hermeticEnv, json } from './helpers.ts';

const T = { timeout: 30_000 };
const ALPHA = 'server = "http://10.0.0.1:8080"\napi_key = "ka"\n\n[daemon]\nstep_timeout = "2h"\n';
const pendingRow = {
  key: 'server', class: 'connection-change', status: 'pending-drain',
  detail: 'pending: the AIHub address change (same AIHub, same Hub user) drains — new submits wait, the Host restarts the Cell on the new address by itself once idle',
};

function scope(): { env: Record<string, string>; path: string } {
  const env = hermeticEnv();
  const dir = join(env.XDG_CONFIG_HOME!, 'polyforge');
  mkdirSync(dir);
  writeFileSync(join(dir, 'cli.toml'), 'server = "http://hub-d:1"\napi_key = "kd"\n', { mode: 0o600 });
  const path = join(dir, 'cli-alpha.toml');
  writeFileSync(path, ALPHA, { mode: 0o600 });
  return { env, path };
}

function opCtx(env: Record<string, string>, sock: string): OpContext {
  return { hub: {} as AihubClient, engine: udsTransport({ socket: sock }), ...workCalls, profile: '', identity: { user: '', step: '', task: '' }, env, cwd: '/', now: () => new Date() };
}

/** A station whose prepare-server and apply answer as given; it records the file at each call. */
async function station(path: string, prepare: [number, unknown], apply: [number, unknown] | ((n: number) => [number, unknown])) {
  const files: string[] = [];
  let applies = 0;
  const st = await fakeStation((req, res) => {
    files.push(readFileSync(path, 'utf8'));
    if (req.method === 'POST' && req.path === '/profiles/alpha/prepare-server') return json(res, prepare[0], prepare[1]);
    if (req.method === 'POST' && req.path === '/profiles') {
      const [code, body] = typeof apply === 'function' ? apply(applies++) : apply;
      return json(res, code, body);
    }
    json(res, 404, '{"code":"DAEMON-404","detail":"no route"}');
  });
  return { ...st, files };
}

test('a verified address is registered, written into the Cell file and applied', T, async () => {
  const { env, path } = scope();
  const st = await station(path, [200, { profile: 'alpha', server: 'https://hub.example:443', user: 'usr_1' }], [200, { outcomes: [pendingRow] }]);
  const res = await hubSetServer(opCtx(env, st.sock), { profile: 'alpha', server: 'https://hub.example' });
  assert.deepEqual(st.seen.map((s) => `${s.method} ${s.path} ${s.body}`), [
    'POST /profiles/alpha/prepare-server {"server":"https://hub.example"}',
    'POST /profiles {"profile":"alpha"}',
  ]);
  assert.equal(st.files[0], ALPHA, 'the file changed before the Host checked the address');
  assert.equal(readFileSync(path, 'utf8'), ALPHA.replace('http://10.0.0.1:8080', 'https://hub.example'), 'only the server line changes');
  assert.deepEqual(res, { profile: 'alpha', path, server: 'https://hub.example:443', hub_user: 'usr_1', status: 'pending-drain', detail: pendingRow.detail, outcomes: [pendingRow] });
  await st.close();
});

test('a refused check, the default Cell, no station or a bad address write nothing; a refused apply puts the old address back', T, async () => {
  const { env, path } = scope();
  const refused = await station(path, [409, { code: 'DAEMON-409', detail: 'prepare-server: https://other answers this Cell\'s api_key for another Hub user' }], [200, {}]);
  await assert.rejects(hubSetServer(opCtx(env, refused.sock), { profile: 'alpha', server: 'https://other' }), /DAEMON-409: prepare-server: .*another Hub user/);
  assert.equal(readFileSync(path, 'utf8'), ALPHA);
  assert.deepEqual(refused.seen.map((s) => s.path), ['/profiles/alpha/prepare-server']);
  await refused.close();

  await assert.rejects(hubSetServer(opCtx(env, refused.sock), { profile: 'default', server: 'https://hub.example' }), /default Cell/);
  await assert.rejects(hubSetServer(opCtx(env, join(env.HOME!, 'none.sock')), { profile: 'alpha', server: 'https://hub.example' }), /DAEMON-410: cell set-server: no daemon answers/);
  await assert.rejects(hubSetServer(opCtx(env, refused.sock), { profile: 'alpha', server: 'ftp://x' }), /cell set-server/);
  assert.equal(readFileSync(path, 'utf8'), ALPHA);

  const back = await station(path, [200, { profile: 'alpha', server: 'https://hub.example:443', user: 'usr_1' }],
    (n) => (n === 0 ? [409, { code: 'DAEMON-409', detail: 'Cell "alpha" was not changed: same AIHub server' }] : [200, { outcomes: [] }]));
  await assert.rejects(hubSetServer(opCtx(env, back.sock), { profile: 'alpha', server: 'https://hub.example' }), /DAEMON-409: cell set-server: the Host did not apply the new address .* the file keeps its old server/);
  assert.equal(readFileSync(path, 'utf8'), ALPHA, 'the refused address stayed in the file');
  assert.deepEqual(back.seen.map((s) => s.path), ['/profiles/alpha/prepare-server', '/profiles', '/profiles'], 'the restored file is applied again');
  await back.close();
});

test('the current address is no change: nothing is written or applied', T, async () => {
  const { env, path } = scope();
  const st = await station(path, [200, { profile: 'alpha', server: 'http://10.0.0.1:8080', user: 'usr_1' }], [200, {}]);
  const res = await hubSetServer(opCtx(env, st.sock), { profile: 'alpha', server: 'http://10.0.0.1:8080/' });
  assert.equal(res.status, 'unchanged');
  assert.equal(readFileSync(path, 'utf8'), ALPHA);
  assert.deepEqual(st.seen.map((s) => s.path), ['/profiles/alpha/prepare-server']);
  await st.close();
});
