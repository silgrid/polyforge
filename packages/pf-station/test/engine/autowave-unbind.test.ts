// autowave-unbind.test.ts (polyforge#305 B8): the auto-pull wave against an unbinding reload — the half of dev.31
// B10's window the submit fix left open. fetchAutoWave checks the execution plane once at the wave's start, then
// awaits the AIHub's ready queue; a reload that removes the Cell's last workspace while it waits closes the plane
// (and finds no held work, the wave having reserved nothing yet). The wave must then enqueue nothing: an auto entry on
// a closed plane is never taken. The Cell here is a real CellEngine (its queue, core, modes and analysis face) and the
// unbind is the real reloadConfig of its file rewritten without the workspace; only the runtime facade and the AIHub's
// ready-queue read are scripted. The same Cell also meets a refused credential: a Cell the heartbeat already found
// degraded by the 401 still reads the queue on its waves, so the denial surfaces as its event, and claims nothing.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LaneCache } from '@polyforge/pf-core/workflow';
import { PfError } from '@polyforge/pf-core/errors';
import { EvQueueFetchDenied } from '@polyforge/pf-engine/observe';
import { executionDisabled, reloadConfig } from '../../src/cells/index.ts';
import { CellEngine, type HostServices } from '../../src/engine/cell.ts';
import type { CellConfig } from '../../src/engine/cellconfig.ts';
import { VerifyQueue } from '../../src/resources/verifyqueue.ts';
import { Plan, configOf, tempDir } from '../cells/harness.ts';

const T = { timeout: 30_000 };

function engine(t: TestContext, clock: { now: number } = { now: Date.now() }, logs: string[] = []): { e: CellEngine; unbind: () => Promise<unknown> } {
  const dir = tempDir(t, 'pf305-wave-');
  const ws = join(dir, 'ws');
  const dataDir = join(dir, 'cells', 'default');
  mkdirSync(ws, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const configPath = join(dir, 'cli.toml');
  const head = 'server = "http://hub.test:8420"\napi_key = "k"\n';
  writeFileSync(configPath, head + `[workspace."${ws}"]\nprojects = ["proj"]\n`);
  const startupFile = configOf(readFileSync(configPath, 'utf8'), configPath);
  const cfg: CellConfig = {
    profile: 'default', displayName: 'default', socketPath: join(dir, 'd.sock'), flagPinned: new Set(), workflowsDir: '',
    piBin: '', claudeBin: '', operatorAgentDir: join(dir, 'agent'), operatorAgentDirExplicit: false, python: '', containerEngine: '',
    maxConcurrent: 2, cellMaxConcurrentJobs: 0, recallTopK: 0, auto: true, heartbeatEveryMs: 60_000, launcher: '', envWarnings: [],
    supervision: { silenceWindowMs: 0, toolWindowMs: 0, stepTimeoutMs: 0, stallWindowMs: 0, modelErrorGraceMs: 0, revalidateEveryMs: 0 },
    configPath, startupFile, mapping: Plan.build([{ workspace: ws, projects: ['proj'] }]), server: 'http://hub.test:8420', apiKey: 'k',
    pendingAPIKey: '', fileAPIKey: 'k', dataDir, harnessRoot: '', gitRemoteBase: '', machineID: 'm-test', executionDisabled: '',
  };
  const host = {
    admission: new VerifyQueue(1, 8),
    laneCache: new LaneCache(join(dir, 'lanes')),
    dataDir: dir,
    env: {},
    pfDir: '',
    defaultLive: () => null,
    upgradeDrainRefusal: () => null,
    loadFile: () => configOf(readFileSync(configPath, 'utf8'), configPath),
    crossCellConflict: () => '',
    pinnedHashes: async () => [],
    log: (line: string) => void logs.push(line),
    now: () => new Date(clock.now),
  } as unknown as HostServices;
  const Ctor = CellEngine as unknown as new (cfg: CellConfig, host: HostServices, role: string) => CellEngine;
  const e = new Ctor(cfg, host, '');
  e.facade = {
    list: () => [],
    loadWorkspace: async () => {},
    refusedBundles: async () => new Map(),
  } as unknown as CellEngine['facade'];
  e.modes.setAuto(true);
  // the unbind: the Cell's file without its workspace, applied by the Host's reload (as `pf config reload` does)
  const unbind = () => {
    writeFileSync(configPath, head);
    return reloadConfig(e.core);
  };
  return { e, unbind };
}

const ready = (id: string, over: { priority?: string; reporter?: string; waitedBy?: number; capabilities?: string[]; claimFor?: string; createdAt?: string; heldBy?: string } = {}) => ({
  item: {
    id, slug: `proj#${id}`, project: 'proj', status: 'ready', priority: over.priority ?? 'normal', bundle_name: 'develop', updated_at: '2026-12-06T10:00:00Z',
    created_at: over.createdAt ?? '2026-12-06T09:00:00Z', reporter: over.reporter ?? '',
  },
  facts: { acceptance: true, analysis: true, analysis_unconfirmed: false },
  claim: { waitedBy: over.waitedBy ?? 0, capabilities: over.capabilities ?? [], claimFor: over.claimFor ?? '', heldBy: over.heldBy ?? '' },
});

test('TestPF305AutoWaveEnqueuesNothingOnAPlaneClosedWhileItAwaitsTheHub (B8)', T, async (t) => {
  const { e, unbind } = engine(t);
  let release!: () => void;
  const hubAnswers = new Promise<void>((resolve) => (release = resolve));
  let asked = false;
  (e.hub as unknown as { readyItems: (p: string) => Promise<unknown[]> }).readyItems = async () => {
    asked = true;
    await hubAnswers;
    return [ready('wi_auto1')];
  };
  const wave = e.fetchAutoWave();
  for (let i = 0; i < 200 && !asked; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(asked, 'the wave never asked the AIHub');
  // the unbind lands while the wave waits: nothing is held or reserved yet, so the reload applies and closes the plane
  await unbind();
  assert.match(executionDisabled(e.core), /no workspace configured/, 'the reload did not close the plane');
  release();
  await wave;
  assert.match(executionDisabled(e.core), /no workspace configured/);
  assert.equal(e.q.isPending('wi_auto1'), false, 'an auto entry was queued on a closed plane');
  assert.equal(e.q.lenPending(), 0);
  assert.equal(e.core.admitting, 0);
});

test('TestPF305AutoWaveOnAnOpenPlaneEnqueues (B8 control)', T, async (t) => {
  const { e } = engine(t);
  (e.hub as unknown as { readyItems: (p: string) => Promise<unknown[]> }).readyItems = async () => [ready('wi_auto2')];
  await e.fetchAutoWave();
  assert.equal(e.q.isPending('wi_auto2'), true, 'the control wave did not enqueue');
});

test('the pull claims in the ready order: the waited-on first, within the free slots', T, async (t) => {
  const { e } = engine(t);
  (e.hub as unknown as { readyItems: (p: string) => Promise<unknown[]> }).readyItems = async () => [
    ready('wi_urgent', { priority: 'urgent', createdAt: '2026-12-06T08:00:00Z' }),
    ready('wi_waited', { priority: 'low', waitedBy: 2 }),
    ready('wi_normal'),
  ];
  await e.fetchAutoWave();
  assert.deepEqual(['wi_waited', 'wi_urgent', 'wi_normal'].map((id) => e.q.isPending(id)), [true, true, false], 'two slots: the waited-on and the urgent');
});

test('another user\'s work item waits out the head start; the operator\'s own and an unknown operator\'s go at once', T, async (t) => {
  const clock = { now: Date.parse('2026-12-07T12:00:00Z') };
  const { e } = engine(t, clock);
  e.core.hb.operator = 'usr_me';
  (e.hub as unknown as { listMachines: () => Promise<unknown> }).listMachines = async () => ({ machines: [
    { id: 'm-other', operator_id: 'usr_other', stale: false }, { id: 'm-culprit', operator_id: 'usr_culprit', stale: false },
    { id: 'm-gone', operator_id: 'usr_gone', stale: true },
  ] });
  (e.hub as unknown as { readyItems: (p: string) => Promise<unknown[]> }).readyItems = async () => [
    ready('wi_theirs', { reporter: 'usr_other' }),
    ready('wi_fix', { reporter: 'usr_me', claimFor: 'usr_culprit' }),
  ];
  await e.fetchAutoWave();
  assert.equal(e.q.isPending('wi_theirs'), false, 'another user\'s work item was claimed before the head start passed');
  assert.equal(e.q.isPending('wi_fix'), false, 'a work item claim_for names another user was claimed at once');
  clock.now += 9 * 60_000;
  await e.fetchAutoWave();
  assert.equal(e.q.isPending('wi_theirs'), false);
  clock.now += 60_000;
  await e.fetchAutoWave();
  assert.equal(e.q.isPending('wi_theirs'), true, 'ten minutes after this host first saw it, it claims');
  assert.equal(e.q.isPending('wi_fix'), true);
});

test('a work item needing a capability nobody declares is never claimed here', T, async (t) => {
  const { e } = engine(t);
  e.core.hb.operator = 'usr_me';
  (e.hub as unknown as { readyItems: (p: string) => Promise<unknown[]> }).readyItems = async () => [ready('wi_gui', { reporter: 'usr_me', capabilities: ['gui'] })];
  await e.fetchAutoWave();
  assert.equal(e.q.isPending('wi_gui'), false);
});

test('a row AIHub holds is skipped without spending a slot, its reason logged once', T, async (t) => {
  const logs: string[] = [];
  const { e } = engine(t, undefined, logs);
  const why = 'component app:core is taken by proj#7 (running)';
  (e.hub as unknown as { readyItems: (p: string) => Promise<unknown[]> }).readyItems = async () => [
    ready('wi_held', { priority: 'urgent', heldBy: why }), ready('wi_a'), ready('wi_b'),
  ];
  await e.fetchAutoWave();
  assert.deepEqual(['wi_held', 'wi_a', 'wi_b'].map((id) => e.q.isPending(id)), [false, true, true], 'the held row took a slot or was claimed');
  await e.fetchAutoWave();
  assert.deepEqual(logs.filter((l) => l.includes(why)), [`daemon: auto-pull leaves proj#wi_held to another host: ${why}`], 'the hold is logged once');
});

test('a reporter with no host up gets no head start', T, async (t) => {
  const { e } = engine(t);
  e.core.hb.operator = 'usr_me';
  (e.hub as unknown as { listMachines: () => Promise<unknown> }).listMachines = async () => ({ machines: [{ id: 'm-gone', operator_id: 'usr_gone', stale: true }] });
  (e.hub as unknown as { readyItems: (p: string) => Promise<unknown[]> }).readyItems = async () => [ready('wi_nohost', { reporter: 'usr_gone' })];
  await e.fetchAutoWave();
  assert.equal(e.q.isPending('wi_nohost'), true);
});

/** Records the Cell's appended events (the observe lane is not started here). */
function events(e: CellEngine): { wi: string; kind: string; body: unknown }[] {
  const out: { wi: string; kind: string; body: unknown }[] = [];
  (e as unknown as { obs: unknown }).obs = { events: () => ({ append: async (wi: string, kind: string, body: unknown) => void out.push({ wi, kind, body }) }) };
  return out;
}

const revoked = () => new PfError('AUTH-401', 'invalid api key');

test('TestAutoWaveOfACellDegradedByARefusedKeyRaisesTheDenialOnce', T, async (t) => {
  const { e } = engine(t);
  const seen = events(e);
  let reads = 0;
  (e.hub as unknown as { readyItems: (p: string) => Promise<unknown[]> }).readyItems = async () => {
    reads++;
    throw revoked();
  };
  // the heartbeat met the 401 first
  e.core.hb.degraded = 'AUTH-401: invalid api key';
  await e.fetchAutoWave();
  await e.fetchAutoWave();
  assert.equal(reads, 2, 'a degraded Cell did not read the ready queue');
  assert.deepEqual(seen.map((x) => [x.wi, x.kind, (x.body as { project: string; class: string }).project, (x.body as { class: string }).class]),
    [['', EvQueueFetchDenied, 'proj', 'authorization']], 'the denial is one event per episode');
});

test('TestAutoWaveOfADegradedCellClaimsNothing', T, async (t) => {
  const { e } = engine(t);
  const seen = events(e);
  (e.hub as unknown as { readyItems: (p: string) => Promise<unknown[]> }).readyItems = async () => [ready('wi_auto3')];
  e.core.hb.degraded = 'AIHub unreachable';
  await e.fetchAutoWave();
  assert.equal(e.q.isPending('wi_auto3'), false, 'a degraded Cell queued work');
  assert.deepEqual(seen, []);
  e.core.hb.degraded = '';
  await e.fetchAutoWave();
  assert.equal(e.q.isPending('wi_auto3'), true, 'the healthy wave did not enqueue');
});

test('TestAutoWaveOfACellWithAnIdentityConflictReadsNothing', T, async (t) => {
  const { e } = engine(t);
  let reads = 0;
  (e.hub as unknown as { readyItems: (p: string) => Promise<unknown[]> }).readyItems = async () => {
    reads++;
    return [];
  };
  e.core.hb.identity = 'this Cell answers as another machine';
  await e.fetchAutoWave();
  assert.equal(reads, 0);
});
