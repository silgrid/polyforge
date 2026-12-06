// autowave-unbind.test.ts (polyforge#305 B8): the auto-pull wave against an unbinding reload — the half of dev.31
// B10's window the submit fix left open. fetchAutoWave checks the execution plane once at the wave's start, then
// awaits the AIHub's ready queue; a reload that removes the Cell's last workspace while it waits closes the plane
// (and finds no held work, the wave having reserved nothing yet). The wave must then enqueue nothing: an auto entry on
// a closed plane is never taken. The Cell here is a real CellEngine (its queue, core, modes and analysis face) and the
// unbind is the real reloadConfig of its file rewritten without the workspace; only the runtime facade and the AIHub's
// ready-queue read are scripted.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LaneCache } from '@polyforge/pf-core/workflow';
import { executionDisabled, reloadConfig } from '../../src/cells/index.ts';
import { CellEngine, type HostServices } from '../../src/engine/cell.ts';
import type { CellConfig } from '../../src/engine/cellconfig.ts';
import { VerifyQueue } from '../../src/resources/verifyqueue.ts';
import { Plan, configOf, tempDir } from '../cells/harness.ts';

const T = { timeout: 30_000 };

function engine(t: TestContext): { e: CellEngine; unbind: () => Promise<unknown> } {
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
    supervision: { silenceWindowMs: 0, toolWindowMs: 0, stepTimeoutMs: 0, stallWindowMs: 0, modelErrorGraceMs: 0, askWarmWindowMs: 0, revalidateEveryMs: 0 },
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
    log: () => {},
    now: () => new Date(),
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

const ready = (id: string) => ({
  item: { id, slug: `proj#${id}`, project: 'proj', status: 'queued', priority: 'normal', bundle_name: 'develop', updated_at: '2026-12-06T10:00:00Z' },
  facts: { acceptance: true, analysis: true, analysis_unconfirmed: false },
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
