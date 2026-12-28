import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { recordingHub, deadHubURL as closedPort } from '../../../../test/ts/hub.mts';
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

async function meHub(t: TestContext, users: Record<string, string>): Promise<string> {
  const { url } = await recordingHub(t, req => {
    const user = users[(req.headers.authorization ?? '').replace(/^Bearer /, '')];
    const headers = { 'content-type': 'application/json' };
    if (user !== undefined && req.uri === '/api/v1/me') {
      return { status: 200, headers, body: JSON.stringify({ id: user, display_name: user, type: 'human' }) + '\n' };
    }
    if (user !== undefined && req.uri === '/api/v1/machines/heartbeat') {
      return { status: 200, headers, body: JSON.stringify({ registered: false, machine_id: 'm-test', operator_id: user }) + '\n' };
    }
    return { status: 401, headers, body: '{"code":"AUTH-401","detail":"invalid api key"}' };
  });
  return url;
}

interface AlphaHub extends TestHubContext {
  /** the address alpha serves */
  url: string;
  fileOn(server: string, apiKey?: string): void;
}

async function alphaHub(t: TestContext, profile = 'alpha'): Promise<AlphaHub> {
  const url = await meHub(t, { 'k-old': 'usr_1', 'k-new': 'usr_1' });
  const dataDir = tempDir(t);
  const path = join(dataDir, 'config.toml');
  const tc = testHubContext({ profile, dataDir, server: url, apiKey: 'k-old', newHub: realHub, configPath: path });
  setMachineKey(tc.core, await loadOrCreateMachineKey(dataDir));
  await writeIdentity(dataDir, { server: url, user: 'usr_1' });
  await writeEffective(dataDir, { apiKey: 'k-old', pendingAPIKey: '' });
  const fileOn = (server: string, apiKey = 'k-old') => {
    const f = configOf(`[hub.${profile}]\nserver = "${server}"\napi_key = "${apiKey}"\n`, path);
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
  // as after a kill -9: the file written, the reload never came
  const resumed = await assembleHubIdentity(input(b));
  assert.equal(resumed.server, a.url);
  assert.equal(resumed.pendingServer, b);
  assert.equal((await readEffective(dataDir))?.pendingServer, b, 'the resumed change must stay registered');
  // the identity already moved: the leftover goes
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
