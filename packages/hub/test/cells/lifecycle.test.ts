// lifecycle (polyforge#286 dev.29 E5): Go daemon/lifecycle_test.go, profiles_test.go and the registry half of
// cells_test.go reproduced against src/cells/{lifecycle,registry,profiles}.ts. Go's newTestHost runs real Cells behind
// one UDS; here the Host is the harness's CellRegistry with a scripted lifecycle (E6 owns assembly, Run and the
// socket), and requests go through E0's Router where the Go test used the socket. Go's GET /status, shutdown and the
// step env's Cell targets are E6's (not reproduced here). w286_unbound_machine_test.go: only its Cell-face half (the
// data-plane proxy of an unbound Cell) is reproduced; `pf daemon ensure` and the CLI's local refusals are not the Cell
// face.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Plan, configFile } from '@polyforge/settings';
import { asPfError } from '@polyforge/kernel';
import { Router } from '@polyforge/identity';
import { answerJSON, type Identity } from '@polyforge/contract/host';
import {
  ExecDisabledNoWorkspace,
  applyProfile,
  executionDisabled,
  identityMismatch,
  profileInfo,
  profilesResponse,
  readIdentity,
  recordIdentity,
  registerHubs,
  removeLocked,
} from '../../src/cells/index.ts';
import { configOf, testHubContext, testHost } from './harness.ts';


const T = { timeout: 20_000 };
const dec = (b: Uint8Array) => Buffer.from(b).toString('utf8');
const user = (profile = ''): Identity => ({ kind: 'user', profile });

/** Go newTestHost(default m-def, alpha m-alpha): the default Cell and a serving alpha (server http://hub-alpha:1, key k-alpha, mapping ws-alpha → proj). */
function hostWithAlpha(t: Parameters<typeof testHost>[0]) {
  const h = testHost(t, '[hub.default]\nserver = "http://hub-default:1"\napi_key = "k-default"\n');
  const defWS = join(h.dir, 'ws-default');
  mkdirSync(defWS, { recursive: true });
  h.def.core.ports.live.setMapping(Plan.build([{ workspace: defWS, projects: ['proj'] }]));
  const ws = join(h.dir, 'ws-alpha');
  mkdirSync(ws, { recursive: true });
  const alphaPath = h.hostPath;
  const toml = `server = "http://hub-alpha:1"\napi_key = "k-alpha"\n\n[workspace."${ws}"]\nname = "alpha"\nproject.proj.hub = "alpha"\n`;
  const file = h.writeHub('alpha', toml);
  const alpha = testHubContext({
    profile: 'alpha',
    dataDir: h.reg.hubDataDir('alpha'),
    configPath: alphaPath,
    server: 'http://hub-alpha:1',
    apiKey: 'k-alpha',
    machineID: 'm-alpha',
    file,
  });
  alpha.rt.file = () => configFile(h.hostPath).runtime();
  h.reg.install({ profile: 'alpha', file: alphaPath, hub: alpha.hubRef, invalid: '', removed: false });
  return { ...h, alpha, alphaPath, ws, defWS };
}

/** The PfError of a rejection (Go's *api.Error). */
async function refused(p: Promise<unknown>): Promise<{ code: string; detail: string }> {
  try {
    await p;
  } catch (err) {
    const pe = asPfError(err);
    assert.ok(pe !== null, `not a PfError: ${String(err)}`);
    return { code: pe.code, detail: pe.detail };
  }
  assert.fail('expected a refusal');
}

test('a shared file adds, removes and restores only the selected connection', T, async t => {
  const h = testHost(t);
  const file = configFile(h.hostPath);
  const section = { hub: 'extra' };
  const value = { server: 'http://extra.test:8420', api_key: 'test-key', machine_id: 'm-extra' };
  const saved = await file.update(section, value, file.read(section));
  await applyProfile(h.reg, 'extra');
  const first = h.reg.resolve('extra');
  const rows = profilesResponse(h.reg).profiles!;
  assert.deepEqual(rows.map(row => [row.profile, row.file]), [['default', h.hostPath], ['extra', h.hostPath]]);
  assert.ok(!JSON.stringify(rows).includes(value.api_key));
  const removed = await file.update(section, null, saved);
  await applyProfile(h.reg, 'extra');
  assert.throws(() => h.reg.resolve('extra'), /removed/);
  assert.equal(h.reg.resolve('default'), h.def.hubRef);
  await file.update(section, value, removed);
  await applyProfile(h.reg, 'extra');
  assert.notEqual(h.reg.resolve('extra'), first);
  assert.deepEqual(h.lifecycle.started, ['extra', 'extra']);
  assert.deepEqual(h.lifecycle.stopped, ['extra: Cell removed']);
});

// Go lifecycle_test.go:19 TestRemoveKeepsStateAndRestoreChecksIdentity
test('TestRemoveKeepsStateAndRestoreChecksIdentity: remove stops a Cell and keeps its state dir; default and a busy Cell are refused; a restore over another server needs a new profile', T, async (t) => {
  const h = hostWithAlpha(t);
  const alpha = h.alpha.core;
  await recordIdentity(alpha, 'usr_a');
  const dir = alpha.dataDir;
  assert.deepEqual(await readIdentity(dir), { server: 'http://hub-alpha:1', user: 'usr_a' });
  const removeProfile = (p: string) => h.reg.lifeLock.run(() => removeLocked(h.reg, p)); // Go Host.removeProfile
  assert.equal((await refused(removeProfile('default'))).code, 'DAEMON-400', 'default must not be removable');
  // a queued submit is held work
  h.alpha.rt.pending = 1;
  h.alpha.rt.queued = 1;
  h.alpha.rt.idle = false;
  const busy = await refused(removeProfile('alpha'));
  assert.equal(busy.code, 'DAEMON-409');
  assert.match(busy.detail, /holds work/);
  assert.deepEqual(h.lifecycle.stopped, [], 'a refused removal stopped nothing');
  h.alpha.rt.pending = 0;
  h.alpha.rt.queued = 0;
  h.alpha.rt.idle = true;
  await removeProfile('alpha');
  assert.deepEqual(h.lifecycle.stopped, ['alpha: Cell removed']);
  assert.ok(existsSync(dir), 'the state dir must be kept');
  assert.throws(() => h.reg.resolve('alpha'), (err: Error) => {
    assert.equal(asPfError(err)?.code, 'DAEMON-404');
    assert.match(err.message, /removed/);
    return true;
  }, 'a removed Cell must refuse its requests');
  assert.match(await identityMismatch('alpha', dir, 'http://other-hub:1'), /new profile/);
  assert.equal(await identityMismatch('alpha', dir, 'http://HUB-ALPHA:1/'), '', 'the same server (another spelling) is the same identity');
  const row = profilesResponse(h.reg).profiles!.find((p) => p.profile === 'alpha');
  assert.equal(row?.state, 'removed');
});

// Go lifecycle_test.go:76 TestNamedCellFileWithoutAPIKeyIsReportedNotShadowed
test('TestNamedCellFileWithoutAPIKeyIsReportedNotShadowed: a reload of a named file without api_key is refused and reported; restoring the key clears the notice', T, async (t) => {
  const h = hostWithAlpha(t);
  h.writeHub('alpha', 'server = "http://hub-alpha:1"\n');
  const r = await refused(applyProfile(h.reg, 'alpha'));
  assert.match(r.detail, /api_key is not set/, 'a reload of a file without api_key must be refused naming the key');
  const row = profileInfo(h.alpha.core, 'alpha', '');
  assert.match(row.reason ?? '', /its file is not applied/);
  assert.match(row.reason ?? '', /api_key is not set/);
  assert.equal(h.reg.resolve('alpha'), h.alpha.hubRef, 'the serving Cell keeps serving');
  h.writeHub('alpha', `server = "http://hub-alpha:1"\napi_key = "k-alpha"\n\n[workspace."${h.ws}"]\nname = "alpha"\nproject.proj.hub = "alpha"\n`);
  await applyProfile(h.reg, 'alpha');
  assert.equal(profileInfo(h.alpha.core, 'alpha', '').reason, '', 'a restored file clears the notice');
});

// Go lifecycle_test.go:104 TestVerifyKeyRouteRoutesAndRefuses
test('TestVerifyKeyRouteRoutesAndRefuses: POST /profiles/{profile}/verify-key — an unknown Cell is DAEMON-404, an empty key DAEMON-400, the key never echoed', T, async (t) => {
  const h = hostWithAlpha(t);
  const router = new Router({ hubs: h.reg });
  registerHubs(router, { registry: h.reg, stampSessionWriter: () => null });
  const post = async (profile: string, body: string) => {
    const res = await router.dispatch({ method: 'POST', path: `/profiles/${profile}/verify-key`, body: Buffer.from(body) }, user(''));
    return { code: res.status, body: dec(res.body) };
  };
  const ghost = await post('ghost', '{"api_key":"k-secret"}');
  assert.equal(ghost.code, 404);
  assert.match(ghost.body, /DAEMON-404/);
  assert.doesNotMatch(ghost.body, /k-secret/);
  const empty = await post('alpha', '{}');
  assert.equal(empty.code, 400);
  assert.match(empty.body, /DAEMON-400/);
});

// Go profiles_test.go:12 TestProfilesRouteAnswersTheEffectiveIndex (the JSON answer; Go's raw socket read is E6's)
test('TestProfilesRouteAnswersTheEffectiveIndex: GET /profiles names the default Cell with its effective index, the normalized server and no credential', T, async (t) => {
  const hostToml = '[hub.default]\nserver = "http://Hub.example:8420/"\napi_key = "secret-key-w348"\n';
  const h = testHost(t, hostToml);
  const def = testHubContext({ profile: 'default', dataDir: h.reg.hubDataDir('default'), configPath: h.hostPath, server: 'http://Hub.example:8420/', apiKey: 'secret-key-w348', file: configOf(hostToml, h.hostPath) });
  const ws = join(h.dir, 'ws');
  def.core.ports.live.setMapping(Plan.build([{ workspace: ws, projects: ['proj'] }]));
  h.reg.install({ profile: 'default', file: h.hostPath, hub: def.hubRef, invalid: '', removed: false });
  const router = new Router({ hubs: h.reg });
  registerHubs(router, { registry: h.reg, stampSessionWriter: () => null });
  const res = await router.dispatch({ method: 'GET', path: '/profiles', body: null }, user(''));
  assert.equal(res.status, 200);
  const body = dec(res.body);
  assert.doesNotMatch(body, /secret-key-w348/);
  const resp = JSON.parse(body);
  assert.equal(resp.profiles.length, 1);
  assert.equal(resp.profiles[0].profile, 'default');
  assert.equal(resp.profiles[0].valid, true);
  assert.equal(resp.profiles[0].server, 'http://hub.example:8420', 'server must be the normalized spelling');
  assert.deepEqual(resp.index, [{ profile: 'default', workspace: ws, projects: ['proj'] }]);
});

// Go cells_test.go:113 TestHostServesTwoCellsBehindOneSocket (the routing and GET /profiles half; GET /status is E6's)
test('TestHostServesTwoCellsBehindOneSocket: each request reaches the Cell its profile names, headerless is default, an unknown profile is DAEMON-404 naming its file', T, async (t) => {
  const h = hostWithAlpha(t);
  const router = new Router({ hubs: h.reg });
  registerHubs(router, { registry: h.reg, stampSessionWriter: () => null });
  router.registerRoute('GET', '/jobs/{wi}/overrides', 'cell', async (req) => answerJSON(200, JSON.stringify(h.reg.coreOf(req.hub!).machineID)));
  const probe = async (profile: string) => {
    const res = await router.dispatch({ method: 'GET', path: '/jobs/wi_none/overrides', body: null }, user(profile));
    return { status: res.status, body: dec(res.body) };
  };
  assert.deepEqual(await probe('alpha'), { status: 200, body: '"m-alpha"\n' });
  assert.deepEqual(await probe(''), { status: 200, body: '"m-default"\n' }, 'a Cell-scoped route without a header lands on default');
  const beta = await probe('beta');
  assert.equal(beta.status, 404);
  assert.match(beta.body, /DAEMON-404/);
  assert.match(beta.body, /unknown profile .*beta/);
  assert.match(beta.body, /config\.toml/);
  const resp = profilesResponse(h.reg);
  assert.equal(resp.profiles?.length, 2);
  assert.equal(resp.index?.length, 2);
  assert.deepEqual(h.reg.machineIDs(), ['m-default', 'm-alpha']);
});

// Go cells_test.go:149 TestHostIsolatesAnInvalidNamedCell (registry half; GET /status is E6's)
test('TestHostIsolatesAnInvalidNamedCell: an invalid named Cell is visible, out of the index and refuses its requests; default serves', T, async (t) => {
  const h = testHost(t);
  const defWS = join(h.dir, 'ws-default');
  h.def.core.ports.live.setMapping(Plan.build([{ workspace: defWS, projects: ['proj'] }]));
  h.reg.install({ profile: 'alpha', file: h.hostPath, hub: null, invalid: 'config.toml [hub.alpha]: line 1: value must be a quoted string', removed: false });
  const resp = profilesResponse(h.reg);
  assert.equal(resp.profiles?.length, 2);
  const bad = resp.profiles![1]!;
  assert.equal(bad.valid, false);
  assert.equal(bad.state, 'invalid');
  assert.match(bad.reason ?? '', /quoted/);
  assert.deepEqual(resp.index?.map((e) => e.profile), ['default'], 'an invalid Cell must not be in the effective index');
  assert.throws(() => h.reg.resolve('alpha'), /no live runtime/, 'a request to the invalid Cell must fail explicitly');
  assert.equal(h.reg.resolve('default'), h.def.hubRef, 'the default Cell must serve');
});

// Go w286_unbound_machine_test.go:79 TestW286UnboundCellServesPlacementVerbs (the Cell-face half: the Host's
// data-plane proxy on an unbound Cell; the CLI verbs, their local --project refusals and GET /status are not ported here)
test('TestW286UnboundCellServesPlacementVerbs: an unbound Cell (execution closed) forwards placement calls to its AIHub and relays a refusal as-is', T, async (t) => {
  const h = testHost(t);
  const def = testHubContext({ profile: 'default', dataDir: h.reg.hubDataDir('default'), configPath: h.hostPath, execDisabled: ExecDisabledNoWorkspace });
  h.reg.install({ profile: 'default', file: h.hostPath, hub: def.hubRef, invalid: '', removed: false });
  assert.equal(def.core.ports.live.getMapping().isEmpty(), true, 'premise: no workspace mapped');
  assert.equal(executionDisabled(def.core), ExecDisabledNoWorkspace);
  def.hub.forwardAnswer = async (_m, _p, body) =>
    Buffer.from(body ?? []).toString('utf8').includes('w286ghost')
      ? { status: 404, contentType: 'application/json', body: Buffer.from('{"code":"PROJECT-404","detail":"project w286ghost not found"}') }
      : { status: 201, contentType: 'application/json', body: Buffer.from('{"id":"mem_1"}') };
  const router = new Router({ hubs: h.reg });
  registerHubs(router, { registry: h.reg, stampSessionWriter: () => null });
  const post = async (path: string, body: unknown) => {
    const res = await router.dispatch({ method: 'POST', path, headers: { 'Content-Type': 'application/json' }, body: Buffer.from(JSON.stringify(body)) }, user(''));
    return { status: res.status, body: dec(res.body) };
  };
  assert.deepEqual(await post('/aihub/api/v1/memories', { project: 'workbench', type: 'fact.note', content: 'w286 unbound cell memory' }), { status: 201, body: '{"id":"mem_1"}' });
  assert.deepEqual(await post('/aihub/api/v1/work-items', { project: 'workbench', goal: 'w286 filed from an unbound Cell' }), { status: 201, body: '{"id":"mem_1"}' });
  // a project AIHub does not know: AIHub's refusal, as-is, never a local mapping refusal
  const ghost = await post('/aihub/api/v1/memories', { project: 'w286ghost', type: 'fact.note', content: 'x' });
  assert.deepEqual(ghost, { status: 404, body: '{"code":"PROJECT-404","detail":"project w286ghost not found"}' });
  assert.equal(def.hub.forwards.length, 3, 'every placement call reached the AIHub');
});
