// machine: the Go machine-identity tests reproduced against src/cells/{machineface,files,
// identity,heartbeat,profiles}.ts. Go: internal/polyforge/daemon/machineface_test.go, machinekey_test.go,
// identity_test.go. The message face (messaging.go: messageLoop, messageFaceWanted) is not ported (machineface.ts
// header), so its assertions have no TS counterpart; the query face's start is CellPorts.startQueries (E6 runs E3's
// queryLoop there).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { api } from '../../../contract/index.ts';
import {
  DaemonIDFile,
  MachineKeyFile,
  MachineRoleInteractive,
  MachineRoleRunner,
  MachineFaceVersion,
  MessageImagesVersion,
  applyHeartbeat,
  assembleHubIdentity,
  faceHeartbeat,
  faceStatus,
  initialFace,
  loadOrCreateMachineKey,
  noteHeartbeat,
  resolveDaemonID,
  setMachineKey,
} from '../../src/cells/index.ts';
import { configOf, tempDir, testHost, testHubContext } from './harness.ts';
import { cellsHost } from './helpers-b.ts';
import { hubConfig, type HubBase } from '../../src/engine/cellconfig.ts';

const T = { timeout: 20_000 };

/** Go newFaceTestDaemon: machine m-face, desired role interactive. */
function faceHub(t: Parameters<typeof tempDir>[0]) {
  const tc = testHubContext({ dataDir: tempDir(t), machineID: 'm-face' });
  tc.core.face = { ...initialFace('', ''), desiredRole: MachineRoleInteractive };
  return tc;
}

const beat = (r: Partial<api.MachineHeartbeatResult>): api.MachineHeartbeatResult => ({ registered: false, machine_id: 'm-face', operator_id: '', ...r });

test('the machine face version is the one AIHub answers, and images in chat messages came with 3', () => {
  const go = readFileSync(join(import.meta.dirname, '../../../../internal/common/api/machines_face.go'), 'utf8');
  assert.equal(/^const MachineFaceVersion = (\d+)$/m.exec(go)?.[1], String(MachineFaceVersion));
  assert.equal(MessageImagesVersion, 3);
  assert.ok(MachineFaceVersion >= MessageImagesVersion);
});

test('the heartbeat card advertises only the methods the station answers: no message.deliver', T, (t) => {
  const { core } = faceHub(t);
  assert.deepEqual(faceHeartbeat(core).capability, { methods: ['progress.query', 'artifact.read'], version: MachineFaceVersion });
});

test('Go TestApplyHeartbeatOldHubDisablesOnlyTheFace: no machine_face_version disables the face only; a later new-shape beat enables it', T, (t) => {
  const { core, rt } = faceHub(t);
  applyHeartbeat(core, beat({}));
  assert.equal(core.face.available, false);
  assert.equal(core.face.queryStarted, false, 'an old hub starts no face loop');
  assert.equal(core.face.version, 0);
  assert.equal(rt.queriesStarted, 0);
  assert.deepEqual(rt.logs, ['daemon: cross-machine face unavailable (the aihub heartbeat carries no machine_face_version); local execution continues']);
  applyHeartbeat(core, beat({}));
  assert.equal(rt.logs.length, 1, 'the unavailable line is logged once');

  applyHeartbeat(core, beat({ machine_face_version: MachineFaceVersion, role: MachineRoleInteractive, multi_machine: true }));
  assert.equal(core.face.available, true);
  assert.equal(core.face.role, MachineRoleInteractive);
  assert.equal(core.face.multiMachine, true);
  assert.equal(core.face.queryStarted, true);
  assert.equal(rt.queriesStarted, 1, 'the query face started (Go: go d.queryLoop)');
  // Go also asserts messageStarted: the message face is not ported (messaging.go)
});

test('Go TestSingleMachineUserStaysIdle: the query face runs for every registered Cell, single-machine or not', T, (t) => {
  const { core, rt } = faceHub(t);
  applyHeartbeat(core, beat({ machine_face_version: MachineFaceVersion, role: MachineRoleInteractive, multi_machine: false }));
  assert.equal(core.face.multiMachine, false);
  assert.equal(core.face.queryStarted, true, 'the query face runs for every registered daemon');
  assert.equal(rt.queriesStarted, 1);
  applyHeartbeat(core, beat({ machine_face_version: MachineFaceVersion, role: MachineRoleRunner, multi_machine: true }));
  assert.equal(rt.queriesStarted, 1, 'started once');
  assert.equal(core.face.role, MachineRoleRunner);
  // Go's messageFaceWanted (single-machine idle, a runner never holds it) is the message face's: not ported
});

test('Go TestSupersededDaemonDropsToRunnerAndKeepsExecution: superseded → runner, the query face continues, /status projects it', T, (t) => {
  const { core, rt } = faceHub(t);
  applyHeartbeat(core, beat({ machine_face_version: MachineFaceVersion, role: MachineRoleInteractive, multi_machine: true }));
  assert.equal(core.face.role, MachineRoleInteractive);
  applyHeartbeat(
    core,
    beat({ machine_face_version: MachineFaceVersion, role: MachineRoleRunner, multi_machine: true, superseded: true, superseded_by: 'm-new' }),
  );
  assert.equal(core.face.role, MachineRoleRunner);
  assert.equal(core.face.superseded, true);
  assert.equal(core.face.supersededBy, 'm-new');
  assert.equal(core.face.queryStarted, true, 'the query face keeps running after supersession');
  assert.equal(rt.queriesStarted, 1);
  assert.deepEqual(rt.logs, ['daemon: interactive role superseded by machine m-new; queries, agents\' letters and local execution continue']);
  const st = faceStatus(core);
  assert.equal(st['role'], MachineRoleRunner);
  assert.equal(st['superseded'], true);
  // a superseded answer that still names interactive drops to runner all the same (Go :136)
  applyHeartbeat(core, beat({ machine_face_version: MachineFaceVersion, role: MachineRoleInteractive, multi_machine: true, superseded: true, superseded_by: 'm-new' }));
  assert.equal(core.face.role, MachineRoleRunner);
  assert.equal(rt.logs.length, 1, 'the superseded line is logged on the transition only');
});

/** The private key's bytes (Go: string(key) compares the ed25519.PrivateKey). */
const keyBytes = (k: { key: import('node:crypto').KeyObject }) => k.key.export({ format: 'der', type: 'pkcs8' }).toString('hex');

test('Go TestMachineKeySurvivesRestartAndIsStable: the key is a 0600 file and a restart reads the same identity', T, async (t) => {
  const dir = tempDir(t);
  const k1 = await loadOrCreateMachineKey(dir);
  assert.notEqual(k1.publicKeyB64, '');
  assert.equal(statSync(join(dir, MachineKeyFile)).mode & 0o777, 0o600);
  const k2 = await loadOrCreateMachineKey(dir);
  assert.equal(k2.publicKeyB64, k1.publicKeyB64);
  assert.equal(keyBytes(k2), keyBytes(k1), 'the key changed across restart');
});

test('Go TestMachineKeysAreDistinctAcrossDaemons: two state dirs, two keys', T, async (t) => {
  const a = await loadOrCreateMachineKey(tempDir(t));
  const b = await loadOrCreateMachineKey(tempDir(t));
  assert.notEqual(a.publicKeyB64, b.publicKeyB64);
});

test('Go TestMachineKeyCorruptRefuses: a corrupt key refuses with a repair hint, never regenerates', T, async (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, MachineKeyFile), 'not-a-seed', { mode: 0o600 });
  await assert.rejects(loadOrCreateMachineKey(dir), /corrupt/);
  assert.equal(readFileSync(join(dir, MachineKeyFile), 'utf8'), 'not-a-seed', 'the corrupt file is left for the operator');
});

test('Go TestMachineKeyInterruptedFirstCreateIsRecovered: an empty key file (a crash mid first create) is created once more', T, async (t) => {
  const dir = tempDir(t);
  const path = join(dir, MachineKeyFile);
  writeFileSync(path, '', { mode: 0o600 });
  const k = await loadOrCreateMachineKey(dir);
  assert.notEqual(k.publicKeyB64, '');
  assert.equal(readFileSync(path, 'utf8').trim().length, 64, 'a 64-hex seed');
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test('Go TestMachineKeyStrayTempIsIgnored: a crash\'s stray temp file neither blocks the start nor is taken for the key; no residue', T, async (t) => {
  const dir = tempDir(t);
  const stray = `.${MachineKeyFile}.tmp-crashed`;
  writeFileSync(join(dir, stray), 'half a seed', { mode: 0o600 });
  const k = await loadOrCreateMachineKey(dir);
  const again = await loadOrCreateMachineKey(dir);
  assert.equal(again.publicKeyB64, k.publicKeyB64);
  for (const name of readdirSync(dir)) {
    assert.ok(!(name.startsWith(`.${MachineKeyFile}.tmp-`) && name !== stray), `a successful create left temp residue ${name}`);
  }
});

test('Go TestResolveDaemonID: the first start records the id; the stored id wins; an explicit match is fine, an explicit mismatch refuses', T, async (t) => {
  const dir = tempDir(t);
  assert.equal(await resolveDaemonID(dir, 'm-host', false), 'm-host');
  assert.equal(readFileSync(join(dir, DaemonIDFile), 'utf8').trim(), 'm-host');
  assert.equal(await resolveDaemonID(dir, 'm-renamed', false), 'm-host', 'the stored id wins over a different default');
  assert.equal(await resolveDaemonID(dir, 'm-host', true), 'm-host', 'an explicit matching value');
  await assert.rejects(resolveDaemonID(dir, 'm-other', true), /refusing to switch identity/);
});

test('Go TestCellIdentityIsPerCell: a named Cell records its own daemon-id under cells/<profile>; a differing machine_id refuses; default untouched', T, async (t) => {
  const { reg, data: root } = testHost(t);
  const assemble = (profile: string, machineID: string) =>
    assembleHubIdentity({
      profile,
      dataDir: reg.hubDataDir(profile),
      server: `http://hub-${profile}:1`,
      apiKey: '',
      flagAPIKey: '',
      seed: machineID !== '' ? machineID : profile === 'default' ? 'm-host' : `m-host-${profile}`,
      explicit: machineID !== '',
    });
  assert.equal(reg.hubDataDir('alpha'), join(root, 'cells', 'alpha'));
  assert.equal((await assemble('alpha', 'm-alpha-1')).machineID, 'm-alpha-1');
  assert.equal(readFileSync(join(root, 'cells', 'alpha', 'daemon-id'), 'utf8').trim(), 'm-alpha-1');
  await assert.rejects(assemble('alpha', 'm-alpha-2'), /mismatch/, 'a differing machine_id refuses the Cell');
  const def = await assemble('default', '');
  assert.notEqual(def.machineID, 'm-alpha-1');
  assert.equal(readFileSync(join(root, 'cells', 'default', 'daemon-id'), 'utf8').trim(), def.machineID);
  assert.equal((await assemble('alpha', '')).machineID, 'm-alpha-1', 'unset: the recorded id wins');
});

test('Go TestHostCellsHoldSeparateMachineKeys: each Cell holds its own machine key in its own state dir and reports its heartbeat outcome', T, async (t) => {
  const h = cellsHost(t, [
    { profile: 'default', machineID: 'm-def' },
    { profile: 'alpha', machineID: 'm-alpha' },
  ]);
  const def = h.hub('default').core;
  const alpha = h.hub('alpha').core;
  // Go: each Cell's Run loads its key (daemon.go:1059-1068); the TS Run is E6's and calls the same two
  for (const core of [def, alpha]) setMachineKey(core, await loadOrCreateMachineKey(core.dataDir));
  const kd = readFileSync(join(def.dataDir, MachineKeyFile), 'utf8');
  const ka = readFileSync(join(alpha.dataDir, MachineKeyFile), 'utf8');
  assert.notEqual(kd, ka, 'machine keys are separate per Cell');
  assert.deepEqual(h.hub('alpha').hub.identity, { machineID: 'm-alpha' }, 'the Cell\'s client signs as its own machine');
  noteHeartbeat(alpha, 'usr_a', null);
  const res = await h.call('', 'GET', '/profiles');
  const rows = (JSON.parse(res.text) as { profiles: { profile: string; machine_id: string; heartbeat: string }[] }).profiles;
  const a = rows.find((p) => p.profile === 'alpha')!;
  assert.equal(a.machine_id, 'm-alpha');
  assert.equal(a.heartbeat, 'ok');
  assert.equal(rows.find((p) => p.profile === 'default')!.heartbeat, undefined, 'the default Cell has not beaten (heartbeat,omitempty)');
});


const machineBase = (displayName: string): HubBase => ({
  displayName, socketPath: '/tmp/none.sock', flagPinned: new Set(), workflowsDir: '', piBin: '',
  operatorAgentDir: '', operatorAgentDirExplicit: false, python: '', containerEngine: '', maxConcurrent: 2, recallTopK: 0,
  heartbeatEveryMs: 60_000, launcher: '', envWarnings: [],
  supervision: { silenceWindowMs: 0, toolWindowMs: 0, stepTimeoutMs: 0, stallWindowMs: 0, modelErrorGraceMs: 0, revalidateEveryMs: 0 },
});

test('default Machine ID is m- plus 12 random lowercase letters or digits, persisted once and unchanged by display name', T, async (t) => {
  const root = tempDir(t);
  const path = join(root, 'config.toml');
  const file = configOf('[hub.default]\nserver = "http://hub-default:1"\napi_key = "k-default"\n', path);
  const build = (displayName: string) => hubConfig(machineBase(displayName), {
    profile: 'default', file, hostRoot: join(root, 'data'), configPath: path, harnessRoot: '', gitRemoteBase: '',
    flagServer: '', flagAPIKey: '', flagMachineID: '', flagClaudeBin: '', flagStepTimeout: false, flagStallWindow: false, flagHeartbeat: false,
  });
  const first = await build('name-a');
  assert.match(first.machineID, /^m-[a-z0-9]{12}$/);
  assert.equal(readFileSync(join(first.dataDir, DaemonIDFile), 'utf8').trim(), first.machineID);
  const renamed = await build('name-b');
  assert.equal(renamed.machineID, first.machineID, 'a display-name change keeps the machine identity');
  assert.equal(renamed.displayName, 'name-b');
});

test('two Cells generate distinct default ids while explicit and persisted ids keep priority', T, async (t) => {
  const root = tempDir(t);
  const path = join(root, 'config.toml');
  const file = configOf(`[hub.default]
server = "http://hub-default:1"
api_key = "k-default"
[hub.alpha]
server = "http://hub-alpha:1"
api_key = "k-alpha"
`, path);
  const build = (profile: string) => hubConfig(machineBase('host'), {
    profile, file, hostRoot: join(root, 'data'), configPath: path, harnessRoot: '', gitRemoteBase: '',
    flagServer: '', flagAPIKey: '', flagMachineID: '', flagClaudeBin: '', flagStepTimeout: false, flagStallWindow: false, flagHeartbeat: false,
  });
  const def = await build('default');
  const alpha = await build('alpha');
  assert.match(def.machineID, /^m-[a-z0-9]{12}$/);
  assert.match(alpha.machineID, /^m-[a-z0-9]{12}$/);
  assert.notEqual(def.machineID, alpha.machineID, 'each Cell gets its own default');
  const explicit = configOf(`[hub.default]
server = "http://hub-default:1"
api_key = "k-default"
machine_id = "m-explicit"
`, path);
  const configured = await hubConfig(machineBase('host'), {
    profile: 'default', file: explicit, hostRoot: join(root, 'other'), configPath: path, harnessRoot: '', gitRemoteBase: '',
    flagServer: '', flagAPIKey: '', flagMachineID: '', flagClaudeBin: '', flagStepTimeout: false, flagStallWindow: false, flagHeartbeat: false,
  });
  assert.equal(configured.machineID, 'm-explicit');
  const legacyData = join(root, 'legacy');
  const persisted = join(legacyData, 'cells', 'default');
  mkdirSync(persisted, { recursive: true });
  writeFileSync(join(persisted, DaemonIDFile), 'm-old-host\n');
  const legacy = configOf('[hub.default]\nserver = "http://hub-default:1"\napi_key = "k-default"\n', path);
  const legacyCfg = await hubConfig(machineBase('host'), {
    profile: 'default', file: legacy, hostRoot: legacyData, configPath: path, harnessRoot: '', gitRemoteBase: '',
    flagServer: '', flagAPIKey: '', flagMachineID: '', flagClaudeBin: '', flagStepTimeout: false, flagStallWindow: false, flagHeartbeat: false,
  });
  assert.equal(legacyCfg.machineID, 'm-old-host', 'existing persisted ids are kept');
  const again = await hubConfig(machineBase('host'), {
    profile: 'default', file: legacy, hostRoot: legacyData, configPath: path, harnessRoot: '', gitRemoteBase: '',
    flagServer: '', flagAPIKey: '', flagMachineID: '', flagClaudeBin: '', flagStepTimeout: false, flagStallWindow: false, flagHeartbeat: false,
  });
  assert.equal(again.machineID, legacyCfg.machineID);
  assert.equal(readFileSync(join(persisted, DaemonIDFile), 'utf8').trim(), legacyCfg.machineID);
});
