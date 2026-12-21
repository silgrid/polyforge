import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { configFile, Plan } from '@polyforge/settings';
import { pendingChange, readEffective, reloadConfig } from '../../src/cells/index.ts';
import { tempDir } from './harness.ts';
import { fileHub, connectedHub, setBusy, statusOf } from './helpers-a.ts';

const T = { timeout: 20_000 };

test('TestReloadAppliesPolicyNextClaim: edits take effect at reload without mutating an earlier claim', T, async t => {
  const c = fileHub(t);
  const live = c.core.ports.live;
  c.write('memory_policy = { record = ["r"] }\nmodels = ["pi:prov/main"]\n');
  assert.equal(live.project(c.ws, 'proj')?.memory_policy, undefined);
  const status = statusOf(await reloadConfig(c.core));
  assert.equal(status['[workspace]'], 'next-claim/next-claim');
  const claimed = live.project(c.ws, 'proj')!;
  assert.deepEqual(claimed.memory_policy?.record, ['r']);
  assert.equal(c.rt.mappingReconciliations, 1);
  assert.deepEqual((await reloadConfig(c.core)).outcomes, []);
  assert.equal(c.rt.mappingReconciliations, 1);
  c.write('');
  await reloadConfig(c.core);
  assert.equal(live.project(c.ws, 'proj')?.memory_policy, undefined);
  assert.deepEqual(claimed.models, ['pi:prov/main']);
  assert.deepEqual(claimed.memory_policy?.record, ['r']);
});

test('only a changed, accepted workspace mapping reconciles projects', T, async t => {
  const c = fileHub(t);
  const extra = tempDir(t);
  c.write(`\n[workspace."${extra}"]\nname = "extra"\nproject.new.hub = "default"\n`);
  c.rt.conflict = () => 'already mapped';
  await assert.rejects(reloadConfig(c.core), /already mapped/);
  assert.equal(c.rt.mappingReconciliations, 0);
  c.rt.conflict = () => '';
  await reloadConfig(c.core);
  assert.equal(c.rt.mappingReconciliations, 1);
  await reloadConfig(c.core);
  assert.equal(c.rt.mappingReconciliations, 1);
});

test('TestRefusedReloadRecordsNoKeyRotation: a reload refused for its mapping applies no api_key change; the acceptable one applies the new key at once', T, async (t) => {
  const dir = tempDir(t);
  const ws = join(dir, 'ws');
  const other = join(dir, 'ws-other');
  mkdirSync(ws, { recursive: true });
  mkdirSync(other, { recursive: true });
  const path = join(dir, 'config.toml');
  const c = await connectedHub(t, { users: { 'k-old': 'usr_1', 'k-new': 'usr_1' }, dataDir: join(dir, 'data'), configPath: path });
  c.core.ports.live.setMapping(Plan.build([{ workspace: ws, projects: ['proj'] }]));
  setBusy(c.rt, true);
  t.after(() => setBusy(c.rt, false));
  const write = (body: string) => writeFileSync(path, `[hub.default]\nserver = "${c.url}"\napi_key = "k-new"\n\n` + body);
  c.rt.file = () => configFile(path).runtime();
  const noRotation = async (what: string) => {
    assert.equal(pendingChange(c.core), '', `${what}: the refused reload left a pending rotation`);
    assert.equal((await readEffective(c.core.dataDir))?.pendingAPIKey ?? '', '', `${what}: the refused reload persisted a pending rotation`);
  };
  c.rt.conflict = p => p.projects().includes('other-proj') ? `Cell alpha: workspace ${other} maps project(s) other-proj in both Cells` : '';
  const mapping = `[workspace."${ws}"]\nname = "ws"\nproject.proj.hub = "default"\n`;
  write(mapping + `[workspace."${other}"]\nname = "other"\nproject.other-proj.hub = "default"\n`);
  await assert.rejects(reloadConfig(c.core), (err: Error) => {
    assert.match(String(err), /DAEMON-409/);
    assert.match(err.message, /nothing was applied/);
    return true;
  });
  await noRotation('cross-Cell conflict');
  write('');
  await assert.rejects(reloadConfig(c.core), /holds work/);
  await noRotation('emptied mapping');
  write(mapping);
  const resp = await reloadConfig(c.core);
  const key = (resp.outcomes ?? []).find((o) => o.key === 'api_key');
  assert.equal(key?.status, 'applied');
  assert.equal(pendingChange(c.core), '');
  assert.equal(c.core.effectiveKey, 'k-new');
  assert.equal(c.hub.key, 'k-new', 'the reload took the new key at once');
});

test('TestW501AgentLanguageReloadIsLive: [host] agent_language applies live; removing it restores "en"', T, async t => {
  const c = fileHub(t);
  const live = c.core.ports.live;
  assert.equal(live.getAgentLanguage(), 'en');
  c.write('\n[host]\nagent_language = "zh"\n');
  assert.equal(statusOf(await reloadConfig(c.core))['agent_language'], 'applied/live');
  assert.equal(live.getAgentLanguage(), 'zh');
  c.write('');
  assert.equal(statusOf(await reloadConfig(c.core))['agent_language'], 'applied/live');
  assert.equal(live.getAgentLanguage(), 'en');
});

test('TestW85bCatalogReloadIsLive: default models are reported by the host and applied to named connections too', T, async t => {
  const c = fileHub(t);
  const edit = '\n[host]\ndefault_models = ["pi:prov/main"]\n';
  c.write(edit);
  const s = statusOf(await reloadConfig(c.core));
  assert.equal(s.default_models, 'applied/live');
  assert.equal(s['[workspace]'], undefined);
  assert.deepEqual(c.core.ports.live.getDefaultModels(), ['pi:prov/main']);
  assert.equal(c.rt.mappingReconciliations, 1);
  c.write('');
  assert.equal(statusOf(await reloadConfig(c.core)).default_models, 'applied/live');
  assert.deepEqual(c.core.ports.live.getDefaultModels(), []);
  assert.equal(c.rt.mappingReconciliations, 2);
  const named = fileHub(t, { profile: 'alpha' });
  named.write(edit);
  assert.equal(statusOf(await reloadConfig(named.core)).default_models, undefined);
  assert.deepEqual(named.core.ports.live.getDefaultModels(), ['pi:prov/main']);
  assert.equal(named.rt.mappingReconciliations, 1);
});

test('TestContainerEngineReloadIsPendingRestart: container_engine is restart-only; back at the startup value it leaves pending', T, async t => {
  const c = fileHub(t);
  c.write('[host]\ncontainer_engine = "podman"\n');
  assert.equal(statusOf(await reloadConfig(c.core)).container_engine, 'pending-restart/restart-only');
  c.write('');
  await reloadConfig(c.core);
  const resp = await reloadConfig(c.core);
  assert.equal(statusOf(resp).container_engine, undefined);
  assert.deepEqual(resp.pending, []);
});

test('host and hub limits reload independently; malformed edits leave the applied snapshot alone', T, async t => {
  const c = fileHub(t);
  const file = configFile(c.path);
  const id = { hub: 'default' };
  await file.update('host', { max_jobs: 5, max_tasks: 3, command_path: ['/test', '/bin'], transient_error_patterns: ['retry'] }, file.read('host'));
  await file.update(id, { max_jobs: 2, heartbeat_every: '12s', machine_id: 'changed' }, file.read(id));
  const result = await reloadConfig(c.core);
  assert.deepEqual(result.pending, ['machine_id']);
  assert.equal(statusOf(result)['host.max_jobs'], 'applied/live');
  assert.equal(statusOf(result).max_jobs, 'applied/live');
  assert.equal(c.core.commandPath, '/test:/bin');
  assert.equal(c.core.heartbeatEveryMs, 12000);
  assert.deepEqual([c.rt.hostMax, c.rt.maxConcurrent, c.rt.hostTaskMax], [5, 2, 3]);
  assert.ok(c.core.ports.live.getTransientErrorRules()?.[0]?.test('Retry'));
  c.write('[host]\nmax_jobs = "invalid"\n');
  await assert.rejects(reloadConfig(c.core), /DAEMON-400/);
  assert.deepEqual([c.rt.hostMax, c.rt.maxConcurrent, c.rt.hostTaskMax], [5, 2, 3]);
});
