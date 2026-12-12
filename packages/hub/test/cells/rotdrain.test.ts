// rotdrain (polyforge#286 dev.31 ROTDRAIN): a pending same-identity rotation no longer waits forever for held job
// records when the AIHub already refuses the Cell's effective key. The rule: GET /api/v1/me answers the old key with
// the typed AUTH-401 and the pending key with 200 → the Cell switches at once, whatever it holds, and marks the
// rotation for the runtime's one-shot check of every held record (reverify_held in effective-connection.json) until
// that check ran. Any other answer leaves the ordinary safe-idle drain alone. The probes go through the real pf-core
// client against a key hub on 127.0.0.1 (the suite runs in a network namespace: tools/netns-run.sh).

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { AihubClient } from '../../src/aihub/index.ts';
import {
  EffectiveFile,
  checkConnectionChange,
  maybeSwitchConnection,
  pendingChange,
  readEffective,
  rotationTick,
  startRotation,
  switchIfRejected,
  writeEffective,
  type HubClient,
  type HubJob,
} from '../../src/cells/index.ts';
import { configOf, tempDir, testHubContext, type TestHubContext } from './harness.ts';

const T = { timeout: 30_000 };

/** How the key hub answers GET /api/v1/me for one key. */
type MeMode = 'ok' | 'auth401' | 'bare401' | 'auth403' | 'core500' | 'hang';

interface MeHub {
  url: string;
  modes: Map<string, MeMode>;
  /** GET /api/v1/me requests per key */
  asked: Map<string, number>;
}

async function meHub(t: TestContext, modes: Record<string, MeMode>): Promise<MeHub> {
  const hub: MeHub = { url: '', modes: new Map(Object.entries(modes)), asked: new Map() };
  const hung: ServerResponse[] = [];
  const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    req.on('end', () => {
      const key = (req.headers.authorization ?? '').replace(/^Bearer /, '');
      if (req.url !== '/api/v1/me') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{"code":"CORE-404","detail":"no route"}');
        return;
      }
      hub.asked.set(key, (hub.asked.get(key) ?? 0) + 1);
      const json = (status: number, body: string) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(body);
      };
      switch (hub.modes.get(key) ?? 'auth401') {
        case 'ok':
          return json(200, '{"id":"usr_1","role":"admin"}');
        case 'auth401':
          return json(401, '{"code":"AUTH-401","detail":"invalid api key"}');
        case 'bare401':
          res.writeHead(401, { 'content-type': 'text/plain' });
          return res.end('unauthorized');
        case 'auth403':
          return json(403, '{"code":"AUTH-403","detail":"forbidden"}');
        case 'core500':
          return json(500, '{"code":"CORE-500","detail":"boom"}');
        case 'hang':
          hung.push(res);
          return;
      }
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(
    () =>
      new Promise<void>((resolve) => {
        for (const r of hung) r.destroy();
        srv.closeAllConnections();
        srv.close(() => resolve());
      }),
  );
  const addr = srv.address();
  if (addr === null || typeof addr === 'string') throw new Error('no address');
  hub.url = `http://127.0.0.1:${addr.port}`;
  return hub;
}

const realNewHub = (server: string, key: string, timeoutMs?: number): HubClient => new AihubClient(server, key, { timeoutMs: timeoutMs ?? 5_000 });

/** A Cell on k-old with a persisted pending rotation to k-new, holding jobs, over the key hub. */
async function rotatingHub(t: TestContext, hub: MeHub, jobs: HubJob[]): Promise<TestHubContext> {
  const dataDir = tempDir(t);
  const c = testHubContext({
    dataDir,
    server: hub.url,
    apiKey: 'k-old',
    pendingAPIKey: 'k-new',
    newHub: realNewHub,
    file: configOf(`server = "${hub.url}"\napi_key = "k-new"\n`, join(dataDir, 'cli.toml')),
  });
  c.rt.jobs = jobs;
  c.core.rotationTiming = { probeEveryMs: 10_000, timeoutMs: 1_000 };
  await writeEffective(dataDir, { apiKey: 'k-old', pendingAPIKey: 'k-new' });
  return c;
}

const job = (state: string, wi = 'wi_held'): HubJob => ({ workItem: wi, project: 'proj', state });

test('TestPF286RotDrainRejectedKeySwitchesWithHeldJobs: the AIHub refuses the old key (typed AUTH-401) and takes the new one — the Cell switches at once whatever job it holds, and marks the check', T, async (t) => {
  for (const state of ['running', 'paused', 'end_pending', 'sealing', 'recovering', 'claiming']) {
    const hub = await meHub(t, { 'k-old': 'auth401', 'k-new': 'ok' });
    const c = await rotatingHub(t, hub, [job(state)]);
    assert.equal(await switchIfRejected(c.core), true, `${state}: the Cell did not switch`);
    assert.equal(pendingChange(c.core), '', `${state}: the rotation is still pending`);
    assert.equal(c.core.effectiveKey, 'k-new');
    assert.equal(c.hub.key, 'k-new', `${state}: the Cell's own client kept the refused key`);
    assert.deepEqual(await readEffective(c.core.dataDir), { apiKey: 'k-new', pendingAPIKey: '', reverifyHeld: true }, `${state}: the switch and its mark land in one write`);
    assert.equal(c.core.reverifyHeld, true);
    assert.ok(c.rt.logs.some((l) => /switched to its rotated api_key/.test(l) && /AUTH-401/.test(l) && /1 job record/.test(l)), `${state}: no log line: ${c.rt.logs.join(' | ')}`);
  }
});

test('TestPF286RotDrainLiveOldKeyStillWaits: while the AIHub still takes the old key the rotation keeps waiting for safe-idle (a running job is waited for)', T, async (t) => {
  const hub = await meHub(t, { 'k-old': 'ok', 'k-new': 'ok' });
  const c = await rotatingHub(t, hub, [job('running')]);
  assert.equal(await switchIfRejected(c.core), false);
  await rotationTick(c.core);
  await maybeSwitchConnection(c.core);
  assert.notEqual(pendingChange(c.core), '', 'the Cell switched under a running job while the old key still worked');
  assert.equal(c.hub.key, 'k-old');
  assert.deepEqual(await readEffective(c.core.dataDir), { apiKey: 'k-old', pendingAPIKey: 'k-new' });
  c.rt.jobs = [];
  await maybeSwitchConnection(c.core);
  assert.equal(pendingChange(c.core), '', 'the idle Cell never switched');
  assert.deepEqual(await readEffective(c.core.dataDir), { apiKey: 'k-new', pendingAPIKey: '' }, 'an idle switch holds nothing to check');
});

test('TestPF286RotDrainOnlyATypedRefusalSwitches: an untyped 401, another refusal, a 5xx, no answer, or a refused new key leave the drain alone', T, async (t) => {
  const cases: Array<[MeMode, MeMode]> = [
    ['bare401', 'ok'],
    ['auth403', 'ok'],
    ['core500', 'ok'],
    ['hang', 'ok'],
    ['auth401', 'auth401'],
    ['auth401', 'core500'],
  ];
  for (const [oldMode, newMode] of cases) {
    const hub = await meHub(t, { 'k-old': oldMode, 'k-new': newMode });
    const c = await rotatingHub(t, hub, [job('paused')]);
    assert.equal(await switchIfRejected(c.core), false, `old ${oldMode} / new ${newMode} switched`);
    assert.equal(c.core.effectiveKey, 'k-old');
    assert.deepEqual(await readEffective(c.core.dataDir), { apiKey: 'k-old', pendingAPIKey: 'k-new' });
  }
  // no AIHub at all
  const dataDir = tempDir(t);
  const c = testHubContext({ dataDir, server: 'http://127.0.0.1:9', apiKey: 'k-old', pendingAPIKey: 'k-new', newHub: realNewHub });
  c.rt.jobs = [job('paused')];
  c.core.rotationTiming = { probeEveryMs: 10_000, timeoutMs: 1_000 };
  assert.equal(await switchIfRejected(c.core), false, 'an unreachable AIHub is no refusal');
});

test('TestPF286RotDrainTickProbesAtMostEveryInterval: the dispatch tick probes only while a rotation waits on held work, at most once per interval, off the tick', T, async (t) => {
  const hub = await meHub(t, { 'k-old': 'ok', 'k-new': 'ok' });
  const c = await rotatingHub(t, hub, [job('paused')]);
  await rotationTick(c.core);
  await rotationTick(c.core);
  assert.equal(hub.asked.get('k-old'), 1, 'a second probe inside the interval');
  c.core.rotationNextAt = 0; // the interval passed
  await rotationTick(c.core);
  assert.equal(hub.asked.get('k-old'), 2);
  // idle: the ordinary switch decides, no probe
  c.rt.jobs = [];
  c.core.rotationNextAt = 0;
  await rotationTick(c.core);
  assert.equal(hub.asked.get('k-old'), 2, 'an idle Cell was probed');
  // nothing pending: nothing to do
  await maybeSwitchConnection(c.core);
  c.rt.jobs = [job('paused')];
  c.core.rotationNextAt = 0;
  await rotationTick(c.core);
  assert.equal(hub.asked.get('k-new') ?? 0, 0, 'a Cell with no pending rotation was probed');
});

test('TestPF286RotDrainCheckClearsTheMark: the tick switches, has the runtime check the held records, then clears the mark; a failed check keeps it and is retried', T, async (t) => {
  const hub = await meHub(t, { 'k-old': 'auth401', 'k-new': 'ok' });
  const c = await rotatingHub(t, hub, [job('paused', 'wi_a'), job('running', 'wi_b')]);
  c.rt.reverifyFail = new Error('the runtime stopped');
  await rotationTick(c.core);
  assert.equal(c.core.effectiveKey, 'k-new', 'the tick did not switch');
  assert.equal(c.rt.reverifies, 1);
  assert.equal(c.core.reverifyHeld, true, 'a failed check cleared the mark');
  assert.equal((await readEffective(c.core.dataDir))?.reverifyHeld, true);
  await rotationTick(c.core);
  assert.equal(c.rt.reverifies, 1, 'the failed check was retried inside the interval');
  c.rt.reverifyFail = null;
  c.rt.reverifyReleased = 1;
  c.core.rotationNextAt = 0;
  await rotationTick(c.core);
  assert.equal(c.rt.reverifies, 2);
  assert.equal(c.core.reverifyHeld, false);
  assert.deepEqual(await readEffective(c.core.dataDir), { apiKey: 'k-new', pendingAPIKey: '' });
  assert.ok(c.rt.logs.some((l) => /1 of 2 job records released/.test(l)), `no check line: ${c.rt.logs.join(' | ')}`);
  c.core.rotationNextAt = 0;
  await rotationTick(c.core);
  assert.equal(c.rt.reverifies, 2, 'a cleared mark checked again');
});

test('TestPF286RotDrainStartSwitchesFirstAndResumesTheMark: a start switches a refused key before anything reconciles, and a mark a kill -9 left is checked again', T, async (t) => {
  // killed with the rotation pending: the start probes and switches before the runtime reconciles
  const hub = await meHub(t, { 'k-old': 'auth401', 'k-new': 'ok' });
  const c = await rotatingHub(t, hub, []);
  await startRotation(c.core);
  assert.equal(c.core.effectiveKey, 'k-new', 'the start did not switch the refused key');
  assert.equal(c.core.reverifyHeld, true);
  // killed after the switch, before the check finished: the record carries the mark
  const dataDir = tempDir(t);
  await writeEffective(dataDir, { apiKey: 'k-new', pendingAPIKey: '', reverifyHeld: true });
  const d = testHubContext({ dataDir, server: hub.url, apiKey: 'k-new', newHub: realNewHub });
  d.rt.jobs = [job('paused')];
  await startRotation(d.core);
  assert.equal(d.core.reverifyHeld, true, 'the start lost the mark');
  assert.equal(hub.asked.get('k-new') ?? 0, 1, 'only the first start probed');
  await rotationTick(d.core);
  assert.equal(d.rt.reverifies, 1);
  assert.equal(d.core.reverifyHeld, false);
  assert.deepEqual(await readEffective(dataDir), { apiKey: 'k-new', pendingAPIKey: '' });
});

test('TestPF286RotDrainMarkSurvivesOtherWritesAndIsAbsentOtherwise: a reload while the mark stands keeps it; an unmarked record is byte-identical to before', T, async (t) => {
  const dataDir = tempDir(t);
  await writeEffective(dataDir, { apiKey: 'k-old', pendingAPIKey: '' });
  assert.equal(readFileSync(join(dataDir, EffectiveFile), 'utf8'), '{"api_key":"k-old"}\n');
  await writeEffective(dataDir, { apiKey: 'k-old', pendingAPIKey: 'k-new', reverifyHeld: true });
  assert.equal(readFileSync(join(dataDir, EffectiveFile), 'utf8'), '{"api_key":"k-old","pending_api_key":"k-new","reverify_held":true}\n');
  const hub = await meHub(t, { 'k-old': 'ok', 'k-new': 'ok', 'k-next': 'ok' });
  const c = await rotatingHub(t, hub, [job('paused')]);
  c.core.reverifyHeld = true;
  await writeEffective(c.core.dataDir, { apiKey: 'k-old', pendingAPIKey: 'k-new', reverifyHeld: true });
  // the file goes back to the effective key: the rotation is dropped, the mark stays
  await checkConnectionChange(c.core, hub.url, 'k-old');
  assert.deepEqual(await readEffective(c.core.dataDir), { apiKey: 'k-old', pendingAPIKey: '', reverifyHeld: true });
});
