// reload (polyforge#286 dev.29 E5): Go daemon/reload_test.go, reload_refusal_key_test.go,
// w501_agent_language_reload_test.go, w85b_catalog_reload_test.go and w159_container_engine_reload_test.go reproduced
// against src/cells/reload.ts. The Cell's file lives on disk and its loadFile port parses it (Go readReloadFile over
// cfg.ConfigPath); the live state is pf-core's LiveState behind the harness's ports.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryPolicyLabel, Plan } from '../../../settings/src/index.ts';
import { pendingChange, readEffective, reloadConfig } from '../../src/cells/index.ts';
import { configOf, tempDir } from './harness.ts';
import { fileHub, connectedHub, setBusy, statusOf } from './helpers-a.ts';

const T = { timeout: 20_000 };

// Go reload_test.go:17 TestReloadAppliesSummarizeLiveAndPolicyNextClaim, less the cut summarize lane (dev.30 D4)
test('TestReloadAppliesPolicyNextClaim: [memory_policy] is next-claim and a hand edit waits for the reload; a [summarize] table is accepted and reports nothing', T, async (t) => {
  const c = fileHub(t);
  const live = c.core.ports.live;
  c.write(`\n[summarize]\nmodels = ["pi:m-a"]\nlanguage = "Japanese"\n\n[memory_policy."${c.ws}".default]\nrecord = ["r"]\n`);
  assert.equal(live.memoryPolicyOf(c.ws), null, 'a hand edit was served before any reload');
  const status = statusOf(await reloadConfig(c.core));
  assert.equal(status[MemoryPolicyLabel], 'next-claim/next-claim', JSON.stringify(status));
  assert.deepEqual(Object.keys(status).filter((k) => k.startsWith('summarize')), [], JSON.stringify(status));
  assert.deepEqual(live.memoryPolicyOf(c.ws)?.get('default')?.record, ['r']);
  // an unrelated reload reports the family no more
  for (const o of (await reloadConfig(c.core)).outcomes ?? []) {
    assert.ok(o.key !== MemoryPolicyLabel && !o.key.startsWith('summarize'), `an unchanged reload reported ${JSON.stringify(o)}`);
  }
  // removing both tables takes the policy away; nothing else is reported
  c.write('');
  await reloadConfig(c.core);
  assert.equal(live.memoryPolicyOf(c.ws), null, 'a removed family left the policy in place');
});

test('only a changed, accepted workspace mapping reconciles projects', T, async t => {
  const c = fileHub(t);
  const extra = tempDir(t);
  c.write(`\n[workspace."${extra}"]\nprojects = ["new"]\n`);
  c.rt.conflict = () => 'already mapped';
  await assert.rejects(reloadConfig(c.core), /already mapped/);
  assert.equal(c.rt.mappingReconciliations, 0);
  c.rt.conflict = () => '';
  await reloadConfig(c.core);
  assert.equal(c.rt.mappingReconciliations, 1);
  await reloadConfig(c.core);
  assert.equal(c.rt.mappingReconciliations, 1);
});

// Go reload_refusal_key_test.go:19 TestRefusedReloadRecordsNoKeyRotation
test('TestRefusedReloadRecordsNoKeyRotation: a reload refused for its mapping leaves no api_key rotation; the acceptable one records it pending-drain', T, async (t) => {
  const dir = tempDir(t);
  const ws = join(dir, 'ws');
  const other = join(dir, 'ws-other');
  mkdirSync(ws, { recursive: true });
  mkdirSync(other, { recursive: true });
  const path = join(dir, 'cli.toml');
  const c = await connectedHub(t, { users: { 'k-old': 'usr_1', 'k-new': 'usr_1' }, dataDir: join(dir, 'data'), configPath: path });
  c.core.ports.live.setMapping(Plan.build([{ workspace: ws, projects: ['proj'] }])); // Go mappingFor(ws)
  setBusy(c.rt, true); // the Cell is busy, so an adopted rotation would stay pending
  t.after(() => setBusy(c.rt, false));
  const write = (body: string) => writeFileSync(path, `server = "${c.url}"\napi_key = "k-new"\n\n` + body);
  c.rt.file = () => configOf(readFileSync(path, 'utf8'), path); // Go readReloadFile
  const noRotation = async (what: string) => {
    assert.equal(pendingChange(c.core), '', `${what}: the refused reload left a pending rotation`);
    assert.equal((await readEffective(c.core.dataDir))?.pendingAPIKey ?? '', '', `${what}: the refused reload persisted a pending rotation`);
  };

  // a cross-Cell conflict (another Cell serves other-proj in the new directory)
  c.rt.conflict = (p) => {
    try {
      p.workspaceFor('other-proj');
      return `Cell alpha: workspace ${other} maps project(s) other-proj in both Cells`;
    } catch {
      return '';
    }
  };
  write(`[workspace."${ws}"]\nprojects = ["proj"]\n\n[workspace."${other}"]\nprojects = ["other-proj"]\n`);
  await assert.rejects(reloadConfig(c.core), (err: Error & { code?: string }) => {
    assert.match(String(err), /DAEMON-409/);
    assert.match(err.message, /nothing was applied/);
    return true;
  });
  await noRotation('cross-Cell conflict');

  // an emptied mapping while the Cell holds work: refused
  write('');
  await assert.rejects(reloadConfig(c.core), /holds work/);
  await noRotation('emptied mapping');

  // the same file with an acceptable mapping takes the rotation (pending: the Cell is busy)
  write(`[workspace."${ws}"]\nprojects = ["proj"]\n`);
  const resp = await reloadConfig(c.core);
  const key = (resp.outcomes ?? []).find((o) => o.key === 'api_key');
  assert.equal(key?.status, 'pending-drain');
  assert.notEqual(pendingChange(c.core), '');
});

// Go w501_agent_language_reload_test.go:11 TestW501AgentLanguageReloadIsLive
test('TestW501AgentLanguageReloadIsLive: [daemon] agent_language applies live; removing it restores "en"', T, async (t) => {
  const c = fileHub(t);
  const live = c.core.ports.live;
  assert.equal(live.getAgentLanguage(), 'en', 'premise: no key, the live language is the default en');
  c.write('\n[daemon]\nagent_language = "zh-CN"\n');
  assert.equal(statusOf(await reloadConfig(c.core))['agent_language'], 'applied/live');
  assert.equal(live.getAgentLanguage(), 'zh-CN');
  c.write('');
  assert.equal(statusOf(await reloadConfig(c.core))['agent_language'], 'applied/live', 'removing the key is a change too');
  assert.equal(live.getAgentLanguage(), 'en');
});

// Go w85b_catalog_reload_test.go:20 TestW85bCatalogReloadIsLive
test('TestW85bCatalogReloadIsLive: [step_tiers] is a Host-only live family; a named Cell never reports it', T, async (t) => {
  const c = fileHub(t);
  c.write('\n[step_tiers]\ndefault = ["pi:prov/main"]\n');
  assert.equal(statusOf(await reloadConfig(c.core))['[step_tiers]'], 'applied/live');
  assert.deepEqual(c.core.ports.live.getStepTiers(), new Map([['default', ['pi:prov/main']]]));
  c.write('');
  assert.equal(statusOf(await reloadConfig(c.core))['[step_tiers]'], 'applied/live', 'the empty catalog is a change too');
  assert.equal(c.core.ports.live.getStepTiers(), null);
  // a named Cell's reload never reports the Host's family (Go: td.cfg.Profile = "alpha" on the same daemon)
  (c.core as { profile: string }).profile = 'alpha';
  c.write('\n[step_tiers]\ndefault = ["pi:prov/main"]\n');
  const resp = await reloadConfig(c.core);
  assert.equal(statusOf(resp)['[step_tiers]'], undefined, `a named Cell's reload must not report the Host-only catalog: ${JSON.stringify(resp.outcomes)}`);
  assert.equal(c.core.ports.live.getStepTiers(), null, "a named Cell's reload never writes the catalog");
});

// Go w159_container_engine_reload_test.go:14 TestContainerEngineReloadIsPendingRestart
test('TestContainerEngineReloadIsPendingRestart: container_engine is restart-only; back at the startup value it leaves pending', T, async (t) => {
  const c = fileHub(t);
  const write = (v: string) => c.write(v === '' ? '' : `[daemon]\ncontainer_engine = "${v}"\n`);
  write('podman');
  const status = statusOf(await reloadConfig(c.core));
  assert.equal(status['container_engine'], 'pending-restart/restart-only', JSON.stringify(status));
  // set back to the startup baseline: the pending report clears
  write('');
  await reloadConfig(c.core);
  const resp = await reloadConfig(c.core);
  assert.equal(statusOf(resp)['container_engine'], undefined, 'an unchanged container_engine must not be reported');
  assert.deepEqual(resp.pending, []);
});
