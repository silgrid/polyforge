// serverchange: a named Cell moves to another address of its AIHub in place. The new address must answer
// GET /api/v1/me for the Cell's effective key with the Hub user identity.json records; then the change drains like a
// key rotation (new admissions refused) and, once the Cell is idle, identity.json is rewritten and the Host restarts
// the Cell. Another AIHub, another user or an unreachable address is refused and nothing changes. The addresses are
// two key hubs on 127.0.0.1 sharing one key-to-user table (one AIHub reached two ways) or not (another AIHub).

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { asPfError } from '@polyforge/kernel';
import {
  assembleHubIdentity,
  drainRefusal,
  loadOrCreateMachineKey,
  maybeSwitchConnection,
  pendingChange,
  prepareServerChange,
  readEffective,
  readIdentity,
  reloadConfig,
  setMachineKey,
  writeEffective,
  writeIdentity,
} from '../../src/cells/index.ts';
import { configOf, realHub, tempDir, testHubContext, type TestHubContext } from './harness.ts';
import { setBusy } from './helpers-a.ts';

const T = { timeout: 20_000 };

/** A key hub: GET /api/v1/me answers {id} and the heartbeat operator_id for a known key; anything else AUTH-401. */
async function meHub(t: TestContext, users: Record<string, string>): Promise<string> {
  const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    req.on('end', () => {
      const user = users[(req.headers.authorization ?? '').replace(/^Bearer /, '')];
      if (user !== undefined && req.url === '/api/v1/me') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: user, display_name: user, type: 'human' }) + '\n');
        return;
      }
      if (user !== undefined && req.url === '/api/v1/machines/heartbeat') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ registered: false, machine_id: 'm-test', operator_id: user }) + '\n');
        return;
      }
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"code":"AUTH-401","detail":"invalid api key"}');
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => srv.close(() => resolve())));
  const addr = srv.address();
  if (addr === null || typeof addr === 'string') throw new Error('no address');
  return `http://127.0.0.1:${addr.port}`;
}

/** A port nothing listens on. */
async function closedPort(): Promise<string> {
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  if (addr === null || typeof addr === 'string') throw new Error('no address');
  return `http://127.0.0.1:${addr.port}`;
}

interface AlphaHub extends TestHubContext {
  /** the address alpha serves */
  url: string;
  /** points alpha's file at server (the reload reads it) */
  fileOn(server: string, apiKey?: string): void;
}

/** Named Cell alpha on a fresh hub (k-old → usr_1), identity recorded, machine key loaded. */
async function alphaHub(t: TestContext, profile = 'alpha'): Promise<AlphaHub> {
  const url = await meHub(t, { 'k-old': 'usr_1', 'k-new': 'usr_1' });
  const dataDir = tempDir(t);
  const path = join(dataDir, profile === 'default' ? 'cli.toml' : `cli-${profile}.toml`);
  const tc = testHubContext({ profile, dataDir, server: url, apiKey: 'k-old', newHub: realHub, configPath: path });
  setMachineKey(tc.core, await loadOrCreateMachineKey(dataDir));
  await writeIdentity(dataDir, { server: url, user: 'usr_1' });
  await writeEffective(dataDir, { apiKey: 'k-old', pendingAPIKey: '' });
  const fileOn = (server: string, apiKey = 'k-old') => {
    const f = configOf(`server = "${server}"\napi_key = "${apiKey}"\n`, path);
    tc.rt.file = () => f;
  };
  return { ...tc, url, fileOn };
}

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    return asPfError(err)?.detail ?? (err as Error).message;
  }
  assert.fail('expected a refusal');
}

test('a reload onto another address of the same AIHub and user drains, then switches the idle Cell through a Host restart', T, async (t) => {
  const a = await alphaHub(t);
  const b = await meHub(t, { 'k-old': 'usr_1' }); // the same AIHub reached another way
  a.fileOn(b);
  setBusy(a.rt, true);
  const res = await reloadConfig(a.core);
  const row = res.outcomes?.find((o) => o.key === 'server');
  assert.equal(row?.status, 'pending-drain', JSON.stringify(res));
  assert.match(row?.detail ?? '', /same AIHub, same Hub user/);
  assert.deepEqual(res.pending, ['server']);
  assert.match(pendingChange(a.core), new RegExp(`AIHub address change to ${b}`));
  assert.equal((await readEffective(a.core.dataDir))?.pendingServer, b, 'the pending change was not persisted');
  assert.equal(asPfError(drainRefusal(a.core))?.code, 'DAEMON-409', 'a draining Cell must refuse new submits');

  await maybeSwitchConnection(a.core); // busy: no switch
  assert.equal((await readIdentity(a.core.dataDir))?.server, a.url, 'the identity moved while the Cell held work');
  assert.deepEqual(a.rt.reinstalls ?? [], []);

  setBusy(a.rt, false);
  await maybeSwitchConnection(a.core);
  assert.deepEqual(await readIdentity(a.core.dataDir), { server: b, user: 'usr_1' }, 'the identity names the new address, the user kept');
  assert.deepEqual(await readEffective(a.core.dataDir), { apiKey: 'k-old', pendingAPIKey: '' }, 'the record keeps the key and drops the change');
  assert.deepEqual(a.rt.reinstalls, [`its AIHub address changed to ${b}`]);
  assert.notEqual(drainRefusal(a.core), null, 'admissions must stay refused until the old runtime stopped');
  await maybeSwitchConnection(a.core);
  assert.equal(a.rt.reinstalls?.length, 1, 'the restart was asked twice');
});

test('another AIHub or another user, an unreachable address, the default Cell, a taken address and a key change at once are refused and change nothing', T, async (t) => {
  const a = await alphaHub(t);
  const before = await readEffective(a.core.dataDir);
  const check = async (server: string, want: RegExp, key?: string) => {
    a.fileOn(server, key);
    assert.match(await refusal(reloadConfig(a.core)), want);
    assert.equal(pendingChange(a.core), '', `${server}: a refused change left a pending one`);
    assert.deepEqual(await readEffective(a.core.dataDir), before, `${server}: the record changed`);
    assert.deepEqual(await readIdentity(a.core.dataDir), { server: a.url, user: 'usr_1' });
  };
  await check(await meHub(t, { 'k-old': 'usr_2' }), /another Hub user \(usr_2, the Cell's is usr_1\).*keeps serving/);
  await check(await meHub(t, {}), /did not verify this Cell's api_key \(AUTH-401/);
  await check(await closedPort(), /did not verify this Cell's api_key/);
  const taken = await meHub(t, { 'k-old': 'usr_1' });
  a.rt.serverHolders = new Map([[taken, 'beta']]);
  await check(taken, /Cell beta already serves/);
  await check(await meHub(t, { 'k-old': 'usr_1', 'k-new': 'usr_1' }), /changed together/, 'k-new');

  const d = await alphaHub(t, 'default');
  d.fileOn(await meHub(t, { 'k-old': 'usr_1' }));
  assert.match(await refusal(reloadConfig(d.core)), /never changes its AIHub in place; create a new profile for the other AIHub/);
});

test('a file back on the current address drops a pending change', T, async (t) => {
  const a = await alphaHub(t);
  const b = await meHub(t, { 'k-old': 'usr_1' });
  a.fileOn(b);
  setBusy(a.rt, true);
  await reloadConfig(a.core);
  assert.notEqual(pendingChange(a.core), '');
  a.fileOn(a.url);
  await reloadConfig(a.core);
  assert.equal(pendingChange(a.core), '');
  assert.equal(drainRefusal(a.core), null);
  assert.equal((await readEffective(a.core.dataDir))?.pendingServer, undefined);
});

test('prepare registers a verified address on disk only; a start resumes it only while the file names it and the identity does not', T, async (t) => {
  const a = await alphaHub(t);
  const b = await meHub(t, { 'k-old': 'usr_1' });
  assert.match(await refusal(prepareServerChange(a.core, await meHub(t, { 'k-old': 'usr_9' }))), /another Hub user/);
  assert.equal((await readEffective(a.core.dataDir))?.pendingServer, undefined, 'a refused prepare registered the address');
  assert.deepEqual(await prepareServerChange(a.core, b + '/'), { server: b, user: 'usr_1' });
  assert.equal((await readEffective(a.core.dataDir))?.pendingServer, b);
  assert.equal(pendingChange(a.core), '', 'prepare alone must not drain the Cell');

  const dataDir = a.core.dataDir;
  const input = (server: string) => ({ profile: 'alpha', dataDir, server, apiKey: 'k-old', flagAPIKey: '', seed: 'm-alpha', explicit: false });
  // the file written, the reload never came (a kill -9): the Cell starts on its recorded address and drains again
  const resumed = await assembleHubIdentity(input(b));
  assert.equal(resumed.server, a.url);
  assert.equal(resumed.pendingServer, b);
  assert.equal((await readEffective(dataDir))?.pendingServer, b, 'the resumed change must stay registered');
  // the identity already moved (the switch's first write landed): the leftover goes
  await writeIdentity(dataDir, { server: b, user: 'usr_1' });
  const switched = await assembleHubIdentity(input(b));
  assert.equal(switched.server, b);
  assert.equal(switched.pendingServer, '');
  assert.equal((await readEffective(dataDir))?.pendingServer, undefined);
  // registered, the file never written: the leftover goes and the file is judged as usual
  await writeEffective(dataDir, { apiKey: 'k-old', pendingAPIKey: '', pendingServer: a.url });
  const unwritten = await assembleHubIdentity(input(b));
  assert.equal(unwritten.server, b);
  assert.equal(unwritten.pendingServer, '');
  assert.equal((await readEffective(dataDir))?.pendingServer, undefined);
});
