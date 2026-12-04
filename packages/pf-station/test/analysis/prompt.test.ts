// prompt.test.ts — the analysis prompt and the face's route rows (polyforge#286 dev.29 E7). Go:
// internal/polyforge/daemon/pf89_analysis_components_test.go, analysis_tier_test.go, pf101_concise_rule_test.go;
// the template module's twin of src/analysis/analysis_prompt.md (Go embedded it); the eight rows against
// conformance/tables/uds-routes.json.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { UDS_ROUTES } from '@polyforge/pf-core/contract';
import { conciseRule, taskProhibitedActions } from '@polyforge/pf-core/harness';
import { CUT_ROUTES, STATION_ROUTES } from '../../src/routes/index.ts';
import { ANALYSIS_ROUTES, AnalysisPrompt, analysisPrompt } from '../../src/analysis/index.ts';
import { T, World, waitFor, writeLane } from './fixtures.ts';

const repoRoot = join(import.meta.dirname, '..', '..', '..', '..');

test('AnalysisPrompt is the twin of src/analysis/analysis_prompt.md, byte for byte', T, () => {
  assert.equal(AnalysisPrompt, readFileSync(join(repoRoot, 'packages', 'pf-station', 'src', 'analysis', 'analysis_prompt.md'), 'utf8'));
});

test('the eight rows are uds-routes.json\'s task and analysis rows minus the cut spawn, all registered', T, () => {
  const go = UDS_ROUTES.filter((r) => r.layer === 'cell' && (r.path.startsWith('/task/') || r.path.startsWith('/analysis/')));
  assert.equal(go.length, 9);
  const kept = go.filter((r) => !CUT_ROUTES.some((c) => c.scope === 'cell' && c.method === r.method && c.path === r.path));
  assert.deepEqual(new Set(kept.map((r) => `${r.method} ${r.path}`)), new Set(ANALYSIS_ROUTES.map((r) => `${r.method} ${r.path}`)));
  const w = new World();
  const mine = w.router.unregistered().filter((r) => r.scope === 'cell' && (r.path.startsWith('/task/') || r.path.startsWith('/analysis/')));
  assert.deepEqual(mine, [], 'every task and analysis row has its handler');
  assert.ok(STATION_ROUTES.every((r) => !(r.method === 'POST' && r.path === '/task/spawn')));
  return w.dispose();
});

/** The ticket's prompt as the spawned task's runner saw it (Go pf89Prompt). */
async function promptOf(w: World, wi: string): Promise<string> {
  const inventory = w.hub.tickets.get(wi)?.repoInventory;
  w.hub.ticket(wi, '## 背景\n\nthe ticket body\n\n## Acceptance\n\n- AC1 x — carried by build\n', inventory === undefined ? {} : { repoInventory: inventory });
  const res = await w.enqueue(wi);
  assert.equal(res.state, 'scheduled', JSON.stringify(res));
  await waitFor('the runner saw it', () => w.runner.specOf(res.task_id!) !== undefined);
  return w.runner.specOf(res.task_id!)!.prompt;
}

function git(dir: string, ...args: string[]): void {
  execFileSync('git', ['-C', dir, ...args], {
    stdio: 'ignore',
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
}

/** Go pf89Clone: one clone at <ws>/.repo/<name> whose conf declares a component and a threshold. */
function clone(w: World, name: string): void {
  const d = join(w.ws, '.repo', name);
  mkdirSync(join(d, '.polyforge'), { recursive: true });
  mkdirSync(join(d, 'src'), { recursive: true });
  git(d, 'init', '-q', '-b', 'main');
  writeFileSync(join(d, '.polyforge', 'verify-scope.conf'), 'component=core|src\nepic_units=9\n');
  writeFileSync(join(d, 'src', 'a.go'), 'package a\n');
  git(d, 'add', '-A');
  git(d, 'commit', '-q', '-m', 'fixture');
}

/** Go pf89SharedScripts: the workflow's real shared scripts in the test's lane directory. */
function sharedScripts(w: World): void {
  cpSync(join(repoRoot, 'workflows', '_shared', 'scripts'), join(w.wf, '_shared', 'scripts'), { recursive: true });
}

test('PF89AnalysisPromptCarriesTheComponentSection: template, division, ticket — in that order', T, async () => {
  const w = await new World().start();
  try {
    w.hub.ticket('wi_pf89_a', '', { repoInventory: ['repoA', 'repoB'] });
    sharedScripts(w);
    clone(w, 'repoA');
    const p = await promptOf(w, 'wi_pf89_a');
    for (const s of ['各仓库组件划分与生效阈值', 'component core  [src]  declared', 'epic_units 9 (declared)', '没有附带这一节时', '仓库 repoB 在工作区没有 clone', '# 工单', 'the ticket body']) {
      assert.ok(p.includes(s), s);
    }
    const iTpl = p.indexOf('升级 epic 建议');
    const iIntro = p.indexOf('各仓库组件划分与生效阈值（');
    const iSec = p.indexOf('component core  [src]  declared');
    const iBody = p.indexOf('# 工单');
    assert.ok(iTpl >= 0 && iTpl < iIntro && iIntro < iSec && iSec < iBody, `${iTpl} ${iIntro} ${iSec} ${iBody}`);
  } finally {
    await w.dispose();
  }
});

test('PF89MissingCloneWritesTheFallbackLine', T, async () => {
  const w = await new World().start();
  try {
    w.hub.ticket('wi_pf89_b', '', { repoInventory: ['repoA'] });
    const p = await promptOf(w, 'wi_pf89_b');
    assert.ok(p.includes('仓库 repoA 在工作区没有 clone——按默认阈值判断'), p);
    assert.ok(p.includes('# 工单') && p.includes('the ticket body'));
  } finally {
    await w.dispose();
  }
});

test('PF89UnusableToolWritesTheFallbackLine', T, async () => {
  const w = await new World().start();
  try {
    w.hub.ticket('wi_pf89_c', '', { repoInventory: ['repoA'] });
    clone(w, 'repoA');
    assert.ok((await promptOf(w, 'wi_pf89_c')).includes('组件划分未附带（工具不可用）——按默认阈值判断'));
  } finally {
    await w.dispose();
  }
});

test('PF89FailingToolWritesTheFallbackLine', T, async () => {
  const w = await new World().start();
  try {
    w.hub.ticket('wi_pf89_d', '', { repoInventory: ['repoA'] });
    sharedScripts(w);
    clone(w, 'repoA');
    writeFileSync(join(w.wf, '_shared', 'scripts', 'components.py'), 'import sys\nsys.exit(3)\n');
    assert.ok((await promptOf(w, 'wi_pf89_d')).includes('组件划分未附带（工具失败）——按默认阈值判断'));
  } finally {
    await w.dispose();
  }
});

test('PF89StuckToolTimesOutAndWritesTheFallbackLine: killed at the bound, the dispatch proceeds', T, async () => {
  const w = await new World({ componentsTimeoutMs: 300 }).start();
  try {
    w.hub.ticket('wi_pf89_e', '', { repoInventory: ['repoA'] });
    sharedScripts(w);
    clone(w, 'repoA');
    writeFileSync(join(w.wf, '_shared', 'scripts', 'components.py'), 'import time\ntime.sleep(600)\n');
    const started = Date.now();
    const p = await promptOf(w, 'wi_pf89_e');
    assert.ok(Date.now() - started < 10_000);
    assert.ok(p.includes('组件划分未附带（工具超时）——按默认阈值判断'), p);
    const left = execFileSync('ps', ['-eo', 'args'], { encoding: 'utf8' }).split('\n').filter((l) => l.includes(join(w.wf, '_shared')));
    assert.deepEqual(left, [], 'the stuck tool\'s process group is gone');
  } finally {
    await w.dispose();
  }
});

test('PF89ProjectReposCarryTheDivisionToo: no inventory falls back to the project\'s repositories', T, async () => {
  const w = await new World().start();
  try {
    w.hub.projectRepos.set('proj', ['repoA']);
    sharedScripts(w);
    clone(w, 'repoA');
    const p = await promptOf(w, 'wi_pf89_g');
    assert.ok(p.includes('component core  [src]  declared') && p.includes('epic_units 9 (declared)'), p);
  } finally {
    await w.dispose();
  }
});

test('PF89NoRepositoryNamesNoSection', T, async () => {
  const w = await new World().start();
  try {
    const p = await promptOf(w, 'wi_pf89_f');
    for (const absent of ['（工具对本票各仓库的输出', '组件划分：', '组件划分未附带']) assert.ok(!p.includes(absent), absent);
    assert.ok(p.includes('升级 epic 建议') && p.includes('the ticket body'));
  } finally {
    await w.dispose();
  }
});

const tierLane = `max_rewinds: 3
defaults:
  tiers:
    judgment: [pi:prov/lane-judge]
steps:
  - id: build
    model_candidates: [pi:prov/build-a]
  - id: review
    model_tier: judgment
    gate: true
    on_fail: { target: build }
  - id: merge
`;

test('AnalysisTierPrompt: the catalog and the lane step table ride the prompt; empty and unreadable fall back', T, async () => {
  const w = await new World({ catalog: { main: ['pi:prov/main', 'claude:main'], judgment: ['pi:prov/judge'] } }).start();
  try {
    writeLane(w.wf, 'develop', tierLane);
    const item = { ...(await w.hub.client.getWorkItem(w.hub.ticket('wi_tieran', '## 背景\n\nthe ticket body\n').id)) };
    let p = await analysisPrompt(w.face, item);
    for (const want of ['步骤能力档目录与车道 step 表', '- judgment: pi:prov/judge', '- main: pi:prov/main, claude:main', '| build |  | pi:prov/build-a |', '| review | judgment |  |', '| merge |  |  |', '按每个 step 的判断/机械程度']) {
      assert.ok(p.includes(want), want);
    }
    assert.ok(p.indexOf('- judgment:') < p.indexOf('- main:'), 'tiers in name order');
    w.catalog = null;
    p = await analysisPrompt(w.face, item);
    assert.ok(p.includes('Host 未配置 [step_tiers]（目录为空）') && !p.includes('- main:'));
    p = await analysisPrompt(w.face, { ...item, bundle_name: 'nosuch-lane' });
    assert.ok(p.includes('本机不可读') && !p.includes('| build |'));
  } finally {
    await w.dispose();
  }
});

test('PF101AnalysisPromptCarriesConciseRuleOnce: after the prohibited actions, before the template', T, async () => {
  const w = await new World().start();
  try {
    const p = await analysisPrompt(w.face, await w.hub.client.getWorkItem(w.hub.ticket('wi_pf101', '## 背景\n\nthe ticket body\n').id));
    const rule = conciseRule();
    assert.equal(p.split(rule).length - 1, 1);
    const prohibited = p.indexOf('# Prohibited actions');
    const tpl = p.indexOf('提交前分析任务');
    const at = p.indexOf(rule);
    assert.ok(prohibited >= 0 && tpl >= 0 && at > prohibited && at < tpl, `${prohibited} ${at} ${tpl}`);
    assert.ok(p.startsWith(taskProhibitedActions(w.ws) + '\n'));
  } finally {
    await w.dispose();
  }
});

test('an unmapped project answers the typed DAEMON-412 refusal, never another workspace', T, async () => {
  const w = await new World().start();
  try {
    w.hub.ticket('wi_unmapped', '## 背景\n\nx\n', { project: 'elsewhere' });
    const res = await w.enqueue('wi_unmapped');
    assert.equal(res.state, 'failed');
    assert.equal(res.detail, 'DAEMON-412: project "elsewhere" is not mapped on this daemon — task spawn takes a mapped project name, never a path (`pf doctor` checks the mapping)');
  } finally {
    await w.dispose();
  }
});
