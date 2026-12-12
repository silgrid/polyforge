// The model-candidate precedence chain (polyforge#286 dev.29 B2), replaying
// the Go tests of internal/polyforge/workspace case by case — each test's
// title carries its Go test name:
//
//   compose_test.go            8/9   (TestSummarizeSettingsLane went with the
//                                     summarize settings, dev.30 D4)
//   tiers_test.go              1/4   (the capability tier is gone, polyforge#316:
//                                     TestTiersSection stays — the retired
//                                     section still parses — and the tier
//                                     precedence cases became TestW316*)
//   task_models_test.go        4/4
//   w286_host_tier_resolve_test.go 4/6 (rewritten over the host default chain)
//   params_test.go             3/3
//   w432_candidate_keys_test.go 4/4
//
// The loader-side cases (TestTiersSection, TestLoadTaskKey*, TestW78
// WorkspaceParamsParse, the StaleKeys tests) run against wsyaml.ts. Go's
// reflect.DeepEqual tells nil from empty; so do these comparisons (null vs
// [] / an absent Map entry).

import { DefaultKey } from '@polyforge/kernel';
import { tempDir } from './config-helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { repoRoot } from '../../contract/scripts/gen-contract.ts';
import {
  composeCandidates, composeStepParams, composeStepParamsWithOverlay, DefaultTierName,
  isPlaceholder, missingTaskModelsError, normalizeModels, PlaceholderPrefix, resolveSteps, bundles,
  stepModelSources, stepParamSources, stepResolutionHarnesses, taskModels,
  type Catalog, type StepResolution,
} from '../src/config/compose.ts';
import {
  bundlelessKey, FileName, loadWorkspaceYAML, staleKeys, StaleKeyHint, StaleKeySection, TaskKey, type WorkspaceConfig,
} from '../../workspace/src/config/wsyaml.ts';
import {
  CodeDefinitionMissing, ContractVersion, Lane, LaneSet, load, loadStrict, MaxParamValueBytes, Step,
} from '../../pf-core/src/workflow/index.ts';
import type { StepOverrides } from '../../execution/src/capsule/overrides.ts';

// ---- fixtures ----

type Obj<T> = Record<string, T>;

function mapOf<T>(o: Obj<T>): Map<string, T> {
  return new Map(Object.entries(o));
}

function map2<T>(o: Obj<Obj<T>>): Map<string, Map<string, T>> {
  return new Map(Object.entries(o).map(([k, v]) => [k, mapOf(v)]));
}

interface StepSpec {
  modelCandidates?: string[] | null;
  /** the step declares the retired model_tier */
  retiredTier?: boolean;
  params?: Obj<string>;
}

function step(id: string, spec: StepSpec = {}): Step {
  const s = new Step('', new Map());
  s.id = id;
  if (spec.modelCandidates !== undefined) s.modelCandidates = spec.modelCandidates;
  if (spec.retiredTier) s.modelTierDeclared = true;
  if (spec.params !== undefined) s.params = mapOf(spec.params);
  return s;
}

function laneOf(defaults: { modelCandidates?: string[] | null; tiersDeclared?: boolean } | null, steps: Step[], name = ''): Lane {
  const l = new Lane('', '');
  l.name = name;
  if (defaults !== null) l.defaults = { modelCandidates: defaults.modelCandidates ?? null, tiersDeclared: defaults.tiersDeclared ?? false };
  l.steps = steps;
  return l;
}

/** Go's bundleWith: defaults only when non-nil. */
function bundleWith(defaults: string[] | null, steps: Step[]): Lane {
  return laneOf(defaults === null ? null : { modelCandidates: defaults }, steps);
}

function cfgOf(o: { models?: Obj<Obj<string[]>>; tiers?: Obj<Obj<string[]>>; params?: Obj<Obj<Obj<string>>> } = {}): WorkspaceConfig {
  return {
    models: o.models ? map2(o.models) : null,
    skip: null,
    by: null,
    params: o.params ? new Map(Object.entries(o.params).map(([p, v]) => [p, map2(v)])) : null,
    tiers: o.tiers ? map2(o.tiers) : null,
  };
}

/** Go's models(project, entry). */
function models(project: string, entry: Obj<string[]>): WorkspaceConfig {
  return cfgOf({ models: { [project]: entry } });
}

const cat = (o: Obj<string[]>): Map<string, string[]> => mapOf(o);

const testBundle = () =>
  bundleWith(['prov/weak-a'], [step('grill'), step('fix', { modelCandidates: ['prov/flash'] }), step('release'), step('verification')]);

const compose = (fm: Lane | null, cfg: WorkspaceConfig | null, project: string, manual: string[] | null) => composeCandidates(fm, cfg, project, manual, {}, null);

function writeYaml(content: string): string {
  const ws = tempDir('b2-compose-ws-');
  writeFileSync(join(ws, FileName), content, { mode: 0o600 });
  return ws;
}

/** Load's refusal text ("" when it loads). */
function loadErr(ws: string): string {
  try {
    loadWorkspaceYAML(ws);
    return '';
  } catch (e) {
    return (e as Error).message;
  }
}

const shippedWorkflows = join(repoRoot, 'workflows');
const shippedLane = (name: string) => loadStrict(join(shippedWorkflows, name));

/** Go's stepsDir: a builtin root with lane b declaring code, fix, review, spec. */
function stepsDir(): string {
  const dir = tempDir('b2-compose-steps-');
  mkdirSync(join(dir, 'b'), { recursive: true });
  writeFileSync(join(dir, 'b', 'workflow.yaml'), 'steps:\n  - { id: code }\n  - { id: fix }\n  - { id: review }\n  - { id: spec }\n');
  return dir;
}

/** workflowtest.WriteLane: header + front, every missing definition filled, then contract-valid. */
function writeLane(root: string, name: string, front: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'workflow.yaml'), `contract: ${ContractVersion}\nname: ${name}\ndescription: test lane ${name}\n` + front);
  const { lane, errors } = load(dir);
  for (const e of errors) {
    if (e.code !== CodeDefinitionMissing) continue;
    const id = e.file.slice(e.file.lastIndexOf('/') + 1).replace(/\.md$/, '');
    const vars = [...(lane?.step(id)?.vars?.keys() ?? [])].sort();
    let body = `---\nname: ${id}\ndescription: test definition ${id}\n---\n\nRun ${id}.\n`;
    for (const v of vars) body += `{{${v}}}\n`;
    mkdirSync(dirname(e.file), { recursive: true });
    writeFileSync(e.file, body);
  }
  assert.deepEqual(load(dir).errors, [], `workflowtest: lane ${dir} is not contract-valid`);
  return dir;
}

const errText = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return (e as Error).message;
  }
  return '';
};

// ---- compose_test.go ----

test('TestComposeProjectStepListReplacesThatStep', () => {
  const got = compose(testBundle(), models('p', { fix: ['y/c1', 'y/c2'], release: ['y/r'] }), 'p', null);
  assert.deepStrictEqual(got, mapOf({ grill: ['prov/weak-a'], fix: ['y/c1', 'y/c2'], release: ['y/r'], verification: ['prov/weak-a'] }));
});

test('TestComposeProjectDefaultAndStepPrecedence', () => {
  const got = compose(testBundle(), models('p', { default: ['y/d'], verification: ['y/g'] }), 'p', null);
  assert.deepStrictEqual(got, mapOf({ grill: ['y/d'], fix: ['prov/flash'], release: ['y/d'], verification: ['y/g'] }));
});

test('TestComposePresentEmptyGoverns', () => {
  let got = compose(testBundle(), models('p', { default: ['y/d'], fix: [] }), 'p', null)!;
  assert.deepStrictEqual(got.get('fix'), [], 'fix: want present-empty');
  assert.deepStrictEqual(got.get('grill'), ['y/d']);
  got = compose(testBundle(), models('p', { default: [] }), 'p', null)!;
  for (const [id, l] of got) {
    if (id === 'fix') {
      assert.deepStrictEqual(l, ['prov/flash'], 'a step list outranks the project default');
      continue;
    }
    assert.equal(l.length, 0, `${id}: want empty (default [] governs)`);
  }
  assert.equal(got.size, 4, 'present-empty entries must exist for every step');
});

test('TestComposeUnlistedNilAndBundleOnly', () => {
  const bundleOnly = mapOf({ grill: ['prov/weak-a'], fix: ['prov/flash'], release: ['prov/weak-a'], verification: ['prov/weak-a'] });
  const cfg = models('p', { default: ['y/d'] });
  assert.deepStrictEqual(compose(testBundle(), cfg, 'other', null), bundleOnly, 'unlisted project');
  assert.deepStrictEqual(compose(testBundle(), null, 'p', null), bundleOnly, 'nil config');
  assert.equal(compose(null, cfg, 'p', null), null, 'nil bundle');
  assert.equal(compose(bundleWith(null, [step('a')]), null, 'p', null), null, 'no list anywhere');
});

test('TestComposeOtherProjectUnaffected', () => {
  const cfg = cfgOf({ models: { a: { fix: ['y/a'] }, b: { fix: ['y/b'] } } });
  assert.deepStrictEqual(compose(testBundle(), cfg, 'a', null)!.get('fix'), ['y/a']);
  assert.deepStrictEqual(compose(testBundle(), cfg, 'b', null)!.get('fix'), ['y/b']);
});

test('TestComposeManualBeatsEveryOtherLevel', () => {
  const manual = ['man/a', 'man/b'];
  const cfg = models('p', { default: ['y/d'], fix: ['y/c'] });
  for (const c of [cfg, null]) {
    const got = compose(testBundle(), c, 'p', manual)!;
    for (const s of ['grill', 'fix', 'release']) assert.deepStrictEqual(got.get(s), manual, `step ${s}`);
  }
  assert.deepStrictEqual(compose(testBundle(), models('p', { default: [] }), 'p', manual)!.get('grill'), manual, 'manual must beat a present-empty yaml level');
  assert.deepStrictEqual(compose(testBundle(), cfg, 'p', null)!.get('fix'), ['y/c'], 'without a manual list the yaml chain governs');
});

test('TestNormalizeModels', () => {
  assert.deepStrictEqual(normalizeModels([' pi:a/x ', 'claude: claude-opus-5-5']), ['pi:a/x', 'claude:claude-opus-5-5']);
  assert.deepStrictEqual(normalizeModels(['pi:a/x:low', 'pi:a/x : high', 'pi:a/x']), ['pi:a/x:low', 'pi:a/x:high', 'pi:a/x'], 'effort chain');
  const cases: Obj<[string[] | null, string]> = {
    'empty list': [null, 'models list is empty'],
    'empty id': [['pi:a', ''], 'empty candidate'],
    'blank id': [['pi:a', '  '], 'empty candidate'],
    duplicate: [['pi:a', 'pi:b', ' pi: a'], 'repeats "pi:a"'],
    'no prefix': [['example-gateway/model-a'], '"example-gateway/model-a" needs a harness prefix (pi:… or claude:…)'],
    'unknown prefix': [['codex:gpt-6'], 'unknown harness prefix "codex"'],
    'empty model': [['claude:'], 'names no model'],
    'claude effort': [['pi:a:off', 'claude:m:off'], 'effort "off" is not accepted by claude'],
    'effort dup': [['pi:a:high', 'pi: a : high'], 'repeats "pi:a:high"'],
  };
  for (const [name, [input, want]] of Object.entries(cases)) {
    const msg = errText(() => normalizeModels(input));
    assert.ok(msg !== '' && msg.includes(want), `${name}: err ${msg}, want ${want}`);
  }
  // the whole texts (Go's fmt.Errorf), beyond the Go test's substrings
  assert.equal(errText(() => normalizeModels([])), 'models list is empty');
  assert.equal(errText(() => normalizeModels(['pi:a', ' '])), 'models list has an empty candidate');
  assert.equal(errText(() => normalizeModels(['pi:a', 'pi: a'])), 'models list repeats "pi:a"');
});

test('TestResolveStepsHarnessPerCandidate', () => {
  const fm = bundleWith(['pi:g/glm'], [step('fix'), step('review'), step('spec', { modelCandidates: [] })]);
  const cfg = models('p', { review: ['claude:claude-opus-5-5', 'pi:g/glm'] });
  let rs = resolveSteps('bug-fix', fm, cfg, 'p', null, null)!;
  assert.equal(rs.length, 3);
  const [fix, rev, spec] = rs as [StepResolution, StepResolution, StepResolution];
  assert.equal(fix.modelsFrom, 'bundle bug-fix defaults.model_candidates');
  assert.deepStrictEqual(stepResolutionHarnesses(fix), ['pi']);
  assert.equal(rev.modelsFrom, 'steps.p.review.models');
  assert.deepStrictEqual(stepResolutionHarnesses(rev), ['claude', 'pi']);
  assert.deepStrictEqual(stepResolutionHarnesses(spec), ['pi'], "an empty list runs on pi's default model");
  rs = resolveSteps('bug-fix', fm, cfg, 'p', ['claude:claude-sonnet-5'], null)!;
  assert.equal(rs[0]!.modelsFrom, 'pf submit --models');
  assert.deepStrictEqual(stepResolutionHarnesses(rs[0]!), ['claude']);
  const bad: StepResolution = { project: 'p', bundle: 'b', step: 's', models: ['pi:a', 'x/y'], modelsFrom: 'test' };
  const msg = errText(() => stepResolutionHarnesses(bad));
  assert.ok(msg.includes('p/b/s: candidate 1 (test): "x/y" needs a harness prefix'), msg);
  assert.equal(msg, 'p/b/s: candidate 1 (test): "x/y" needs a harness prefix (pi:… or claude:…)');
});

// ---- tiers_test.go (the retired section) ----

// The capability tier is gone (polyforge#316): the workspace yaml's `tiers:`
// section keeps its grammar (a file that carries it loads as before), and
// nothing composes from it (TestW316RetiredTiersGovernNothing).
test('TestTiersSection', async (t) => {
  const cfg = loadWorkspaceYAML(writeYaml('tiers:\n  e2e:\n    cheap: { models: ["pi:prov/glm"] }\n    mid: { models: [] }\n'));
  assert.ok(cfg !== null);
  assert.deepStrictEqual(cfg.tiers?.get('e2e')?.get('cheap'), ['pi:prov/glm']);
  assert.deepStrictEqual(cfg.tiers?.get('e2e')?.get('mid'), [], 'a declared-empty tier list governs');
  for (const c of [
    { name: 'not a mapping', yaml: 'tiers: [a]\n', needle: 'tiers: must be a mapping' },
    { name: 'empty project entry', yaml: 'tiers:\n  e2e:\n', needle: 'tiers.e2e: entry is empty' },
    { name: 'a bare list', yaml: 'tiers:\n  e2e:\n    cheap: [pi:a]\n', needle: 'tiers.e2e.cheap: must be `{ models: [...] }`' },
    { name: 'another key', yaml: 'tiers:\n  e2e:\n    cheap: { models: [pi:a], attrs: { x: 1 } }\n', needle: 'tiers.e2e.cheap.attrs: not allowed' },
    { name: 'no models', yaml: 'tiers:\n  e2e:\n    cheap: {}\n', needle: 'tiers.e2e.cheap: entry is empty' },
    { name: 'an unprefixed candidate', yaml: 'tiers:\n  e2e:\n    cheap: { models: [glm] }\n', needle: 'tiers.e2e.cheap.models[0]' },
  ]) {
    await t.test(c.name, () => {
      const msg = loadErr(writeYaml(c.yaml));
      assert.ok(msg !== '' && msg.includes(c.needle), `want a refusal naming ${c.needle}, got ${msg}`);
    });
  }
});

test('TestPlaceholderStepListIsUndeclared', () => {
  const lane = laneOf({ modelCandidates: ['pi:example-gateway/model-a'] }, [
    step('sync', { modelCandidates: ['pi:example-claude/claude-opus-5', 'claude:example-x'] }),
    step('mixed', { modelCandidates: ['pi:example-claude/claude-opus-5', 'pi:prov/real'] }),
  ]);
  const cfg = cfgOf({ models: { polyforge: { [DefaultKey]: ['pi:prov/project-default'] } } });
  const got = compose(lane, cfg, 'polyforge', null)!;
  assert.equal(got.get('sync')![0], 'pi:prov/project-default', 'SYMPTOM: the placeholder-only sync list outranked the project default');
  assert.deepStrictEqual(got.get('mixed'), ['pi:example-claude/claude-opus-5', 'pi:prov/real'], 'a list with a real candidate stays declared');
  for (const r of resolveSteps('develop', lane, cfg, 'polyforge', null, null)!) {
    if (r.step === 'sync') assert.equal(r.modelsFrom, 'steps.polyforge.default.models');
  }
  assert.ok(isPlaceholder('pi:example-gateway/model-a'));
  assert.ok(isPlaceholder('claude:example-x'));
  assert.ok(!isPlaceholder('pi:prov/example-not-a-prefix'));
  assert.ok(!isPlaceholder('nope'));
  assert.equal(PlaceholderPrefix, 'example-');
});

test('TestW316ShippedLanesNameNoModels', () => {
  // polyforge#316: a shipped lane names no model and no tier — every step runs
  // on the workspace yaml's lists, else the host default chain.
  for (const name of ['develop', 'epic', 'micro', 'integrate', 'release', 'rehearse']) {
    const lane = shippedLane(name);
    assert.equal(lane.defaults, null, `${name} declares no defaults`);
    assert.deepStrictEqual(lane.retiredKeys(), [], `${name} declares no retired key`);
    for (const s of lane.steps) assert.equal(s.modelCandidates, null, `${name} step ${s.id} names no models`);
    const catalog = cat({ [DefaultTierName]: ['pi:host/default'], cheap: ['pi:host/cheap'] });
    for (const r of resolveSteps(name, lane, null, 'p', null, catalog)!) {
      assert.deepStrictEqual({ models: r.models, from: r.modelsFrom }, { models: ['pi:host/default'], from: 'step_tiers.default' }, `${name} step ${r.step}`);
    }
  }
});

// ---- task_models_test.go ----

test('TestLoadTaskKeyIsRecognized', () => {
  const cfg = loadWorkspaceYAML(writeYaml('steps:\n  e2e:\n    task: { models: [pi:a, claude:b] }\n'));
  assert.ok(cfg !== null, 'steps.<p>.task must load');
  assert.deepStrictEqual(cfg.models?.get('e2e')?.get(TaskKey), ['pi:a', 'claude:b']);
});

test('TestLoadTaskKeyRefusesNonModelKeys', () => {
  for (const [name, entry] of Object.entries({
    max_tokens: 'task: { models: [pi:a], max_tokens: 5 }',
    max_duration: 'task: { models: [pi:a], max_duration: 2h }',
  })) {
    const msg = loadErr(writeYaml('steps:\n  e2e:\n    ' + entry + '\n'));
    assert.ok(msg !== '', `${name}: a non-models key under steps.e2e.task must be refused`);
    assert.ok(msg.includes('steps.e2e.task.'), `${name}: refusal must name the offending key; got ${msg}`);
  }
});

test('TestTaskModelsPrecedence', () => {
  const cfg = cfgOf({ models: {
    both: { [TaskKey]: ['pi:task'], [DefaultKey]: ['pi:default'] },
    default: { [DefaultKey]: ['pi:default'] },
    neither: { code: ['pi:code'] },
  } });
  assert.deepStrictEqual(taskModels(cfg, 'both', null), { list: ['pi:task'], from: 'steps.both.task.models' });
  assert.deepStrictEqual(taskModels(cfg, 'default', null), { list: ['pi:default'], from: 'steps.default.default.models' });
  assert.deepStrictEqual(taskModels(cfg, 'neither', null), { list: null, from: '' });
  const empty = cfgOf({ models: { p: { [TaskKey]: [], [DefaultKey]: ['pi:default'] } } });
  assert.deepStrictEqual(taskModels(empty, 'p', null), { list: [], from: 'steps.p.task.models' }, 'present-empty task list must govern');
  assert.deepStrictEqual(taskModels(null, 'p', null), { list: null, from: '' }, 'nil config');
});

test('TestMissingTaskModelsErrorNamesBothKeys', () => {
  const err = missingTaskModelsError('demo');
  assert.ok(err instanceof Error);
  for (const want of ['demo', 'steps.demo.task.models', 'steps.demo.default.models']) assert.ok(err.message.includes(want), `refusal must name ${want}; got ${err.message}`);
  // the whole text (Go's fmt.Errorf)
  assert.equal(err.message, 'task model candidates for project "demo" are not configured: set steps.demo.task.models or fall back to steps.demo.default.models or the Host catalog\'s step_tiers.default (`pf config set step_tiers.default \'["<harness>:<model>"]\' --host`; there is no default model)');
});

// ---- w286_host_tier_resolve_test.go (over the host default chain, polyforge#316) ----

const w286Lane = () =>
  laneOf({ modelCandidates: ['pi:lane/default'], tiersDeclared: true }, [
    step('t', { retiredTier: true }),
    step('own', { modelCandidates: ['pi:lane/own'] }),
    step('bare'),
  ]);

interface W286Levels {
  yamlStep?: boolean;
  yamlTier?: boolean;
  yamlDefault?: boolean;
  hostCheap?: boolean;
  hostDefault?: boolean;
}

function w286Cfg(l: W286Levels): WorkspaceConfig {
  const pm: Obj<string[]> = {};
  if (l.yamlStep) for (const s of ['t', 'own', 'bare']) pm[s] = ['pi:ws/step-' + s];
  if (l.yamlDefault) pm[DefaultKey] = ['pi:ws/default'];
  return cfgOf({ models: { p: pm }, tiers: l.yamlTier ? { p: { cheap: ['pi:ws/cheap'] } } : undefined });
}

function w286Catalog(l: W286Levels): Map<string, string[]> {
  const c = cat({ unused: ['pi:host/unused'] });
  if (l.hostCheap) c.set('cheap', ['pi:host/cheap', 'claude:host-cheap']);
  if (l.hostDefault) c.set(DefaultTierName, ['pi:host/default']);
  return c;
}

interface W286Want {
  models: string[] | null;
  from: string;
}

/** w286Resolve: one step through all three faces, failing when they disagree. */
function w286Resolve(cfg: WorkspaceConfig | null, catalog: Catalog, manual: string[] | null, ov: StepOverrides, s: string): W286Want {
  const composed = composeCandidates(w286Lane(), cfg, 'p', manual, ov, catalog)?.get(s) ?? null;
  const view = stepModelSources(w286Lane(), cfg, 'p', manual, ov, catalog)?.get(s);
  assert.deepStrictEqual(composed, view?.models ?? null, `${s}: the dispatch composes ${composed}, the override view shows ${view?.models}`);
  if (Object.keys(ov.steps ?? {}).length === 0) {
    for (const r of resolveSteps('lane', w286Lane(), cfg, 'p', manual, catalog)!) {
      if (r.step === s) assert.deepStrictEqual(r.models, composed, `${s}: the workflows/doctor resolution ${r.models} (${r.modelsFrom})`);
    }
  }
  return { models: composed, from: view?.source ?? '' };
}

const noOv: StepOverrides = {};

test('TestW316RetiredTiersGovernNothing', async (t) => {
  // a step still naming the retired model_tier composes exactly like one that
  // names nothing: the yaml tier list, the table's tier row and the lane's
  // tier table are never read
  const cases: [string, W286Levels, W286Want][] = [
    ["the step's own yaml key", { yamlStep: true, yamlTier: true, yamlDefault: true, hostCheap: true, hostDefault: true }, { models: ['pi:ws/step-t'], from: 'steps.p.t.models' }],
    ['the yaml default, never the yaml tier list or the cheap row', { yamlTier: true, yamlDefault: true, hostCheap: true, hostDefault: true }, { models: ['pi:ws/default'], from: 'steps.p.default.models' }],
    ['the host default chain', { yamlTier: true, hostCheap: true, hostDefault: true }, { models: ['pi:host/default'], from: 'step_tiers.default' }],
    ['the lane default', { yamlTier: true, hostCheap: true }, { models: ['pi:lane/default'], from: 'bundle  defaults.model_candidates' }],
  ];
  for (const [name, levels, want] of cases) {
    await t.test(name, () => {
      assert.deepStrictEqual(w286Resolve(w286Cfg(levels), w286Catalog(levels), null, noOv, 't'), want);
      const bare = w286Resolve(w286Cfg(levels), w286Catalog(levels), null, noOv, 'bare');
      assert.deepStrictEqual(bare.models, levels.yamlStep ? ['pi:ws/step-bare'] : want.models, 'the retired key changes nothing');
    });
  }
});

test('TestW286DefaultChainTakesTheCatalogDefault', async (t) => {
  const cases: [string, W286Levels, string, W286Want][] = [
    ["the step's own yaml key first", { yamlStep: true, yamlDefault: true, hostDefault: true }, 'bare', { models: ['pi:ws/step-bare'], from: 'steps.p.bare.models' }],
    ['then the workspace yaml default', { yamlDefault: true, hostDefault: true }, 'bare', { models: ['pi:ws/default'], from: 'steps.p.default.models' }],
    ["then the Host catalog's default row", { hostDefault: true, hostCheap: true }, 'bare', { models: ['pi:host/default'], from: 'step_tiers.default' }],
    ['then the lane default', { hostCheap: true }, 'bare', { models: ['pi:lane/default'], from: 'bundle  defaults.model_candidates' }],
    ["a lane step's own list outranks the catalog default (polyforge#164)", { hostDefault: true }, 'own', { models: ['pi:lane/own'], from: 'bundle  step own model_candidates' }],
  ];
  for (const [name, levels, s, want] of cases) {
    await t.test(name, () => assert.deepStrictEqual(w286Resolve(w286Cfg(levels), w286Catalog(levels), null, noOv, s), want));
  }
});

test('TestW286OverridesOutrankTheCatalogLevels', () => {
  const levels: W286Levels = { hostCheap: true, hostDefault: true };
  const cfg = w286Cfg(levels);
  const catalog = w286Catalog(levels);
  for (const s of ['t', 'own', 'bare']) {
    assert.deepStrictEqual(w286Resolve(cfg, catalog, ['pi:manual/x'], noOv, s), { models: ['pi:manual/x'], from: 'pf submit --models' }, `--models must govern ${s}`);
  }
  const ov: StepOverrides = { steps: { t: { models: ['pi:ov/chain'] } } };
  assert.deepStrictEqual(w286Resolve(cfg, catalog, ['pi:manual/x'], ov, 't'), { models: ['pi:ov/chain'], from: 'step override' }, 'an overlay chain outranks --models and the host chain');
  assert.deepStrictEqual(w286Resolve(cfg, catalog, null, ov, 'bare'), { models: ['pi:host/default'], from: 'step_tiers.default' });
});

test('TestW286NextCompositionSeesAReloadedCatalog', () => {
  const cfg = w286Cfg({});
  const before = cat({ [DefaultTierName]: ['pi:host/default-1'] });
  let got = composeCandidates(w286Lane(), cfg, 'p', null, noOv, before)!;
  assert.deepStrictEqual(got.get('bare'), ['pi:host/default-1']);
  got.get('bare')![0] = 'pi:mutated';
  assert.equal(before.get(DefaultTierName)![0], 'pi:host/default-1', 'a composed list aliases the catalog');
  got = composeCandidates(w286Lane(), cfg, 'p', null, noOv, cat({ [DefaultTierName]: ['pi:host/default-2'] }))!;
  assert.deepStrictEqual(got.get('bare'), ['pi:host/default-2']);
  assert.deepStrictEqual(got.get('t'), ['pi:host/default-2']);
  got = composeCandidates(w286Lane(), cfg, 'p', null, noOv, new Map())!;
  assert.deepStrictEqual(got.get('bare'), ['pi:lane/default'], "after the row's removal");
});

test('TestW286TaskLaneTakesTheCatalogDefault', () => {
  const catalog = cat({ [DefaultTierName]: ['pi:host/default'], cheap: ['pi:host/cheap'] });
  const cfg = cfgOf({ models: {
    both: { [TaskKey]: ['pi:ws/task'], [DefaultKey]: ['pi:ws/default'] },
    default: { [DefaultKey]: ['pi:ws/default'] },
    other: { code: ['pi:ws/code'] },
    emptyd: { [DefaultKey]: [] },
  } });
  const cases: [string, Catalog, string[] | null, string][] = [
    ['both', catalog, ['pi:ws/task'], 'steps.both.task.models'],
    ['default', catalog, ['pi:ws/default'], 'steps.default.default.models'],
    ['other', catalog, ['pi:host/default'], 'step_tiers.default'],
    ['unlisted', catalog, ['pi:host/default'], 'step_tiers.default'],
    ['other', cat({ cheap: ['pi:host/cheap'] }), null, ''],
    ['other', null, null, ''],
  ];
  for (const [project, c, list, from] of cases) assert.deepStrictEqual(taskModels(cfg, project, c), { list, from }, project);
  assert.deepStrictEqual(taskModels(null, 'p', catalog), { list: ['pi:host/default'], from: 'step_tiers.default' }, 'no yaml');
  assert.deepStrictEqual(taskModels(cfg, 'emptyd', catalog), { list: [], from: 'steps.emptyd.default.models' }, 'present-empty default must govern the task lane');
  const r = w286Resolve(cfgOf({ models: { p: { [DefaultKey]: [] } } }), catalog, null, noOv, 'bare');
  assert.deepStrictEqual(r, { models: [], from: 'steps.p.default.models' }, "present-empty default must govern a step's chain too");
  const err = missingTaskModelsError('demo');
  for (const want of ['steps.demo.task.models', 'steps.demo.default.models', 'step_tiers.default']) assert.ok(err.message.includes(want), want);
});

// ---- params_test.go ----

test('TestW78WorkspaceParamsParse', () => {
  const body = 'steps:\n' +
    '  p:\n' +
    '    fix:\n' +
    '      params: { image: "reg/img:1", aux: "" }\n' +
    '    code: { models: [pi:c], params: { image: x } }\n' +
    '    spec: { skip: true, params: { image: y } }\n';
  const cfg = loadWorkspaceYAML(writeYaml(body));
  assert.ok(cfg !== null);
  assert.deepStrictEqual(cfg.params, new Map([['p', map2({ fix: { image: 'reg/img:1', aux: '' }, code: { image: 'x' }, spec: { image: 'y' } })]]));
  assert.ok(!cfg.models?.get('p')?.has('fix'), 'a params-only entry declares no model chain');
  assert.deepStrictEqual(cfg.models?.get('p')?.get('code'), ['pi:c']);
  assert.equal(cfg.skip?.get('p')?.get('spec'), true);

  const at = 'a'.repeat(MaxParamValueBytes);
  const atCfg = loadWorkspaceYAML(writeYaml('steps:\n  p:\n    fix: { params: { image: "' + at + '" } }\n'));
  assert.equal(atCfg?.params?.get('p')?.get('fix')?.get('image'), at, 'a 256-byte value loads');

  const long = 'a' + 'b'.repeat(64);
  for (const [name, [yaml, path, why]] of Object.entries({
    'name shape': ['steps:\n  p:\n    fix: { params: { Image: x } }\n', 'steps.p.fix.params.Image', '^[a-z][a-z0-9_]{0,63}$'],
    'name too long': ['steps:\n  p:\n    fix: { params: { ' + long + ': x } }\n', 'steps.p.fix.params.' + long, '^[a-z][a-z0-9_]{0,63}$'],
    newline: ['steps:\n  p:\n    fix: { params: { image: "a\\nb" } }\n', 'steps.p.fix.params.image', 'one line'],
    'carriage return': ['steps:\n  p:\n    fix: { params: { image: "a\\rb" } }\n', 'steps.p.fix.params.image', 'one line'],
    'over the bound': ['steps:\n  p:\n    fix: { params: { image: "' + at + 'b" } }\n', 'steps.p.fix.params.image', 'at most 256 bytes'],
    'not a string': ['steps:\n  p:\n    fix: { params: { image: 3 } }\n', 'steps.p.fix.params.image', 'string'],
    'not a mapping': ['steps:\n  p:\n    fix: { params: image }\n', 'steps.p.fix.params', 'mapping'],
    empty: ['steps:\n  p:\n    fix: { params: {} }\n', 'steps.p.fix.params', 'empty'],
    'on default': ['steps:\n  p:\n    default: { params: { image: x } }\n', 'steps.p.default.params', 'is no step'],
    'on task': ['steps:\n  p:\n    task: { params: { image: x } }\n', 'steps.p.task.params', 'is no step'],
  } as Obj<[string, string, string]>)) {
    const msg = loadErr(writeYaml(yaml));
    assert.ok(msg !== '' && msg.includes(path) && msg.includes(why), `${name}: refused naming ${path} and ${why}: ${msg}`);
  }
});

test('TestW78ComposeStepParams', () => {
  const lane = laneOf(null, [
    step('fix', { params: { image: 'base', aux: '' } }),
    step('code'),
    step('review', { params: { level: '1' } }),
  ], 'l');
  const cfg = loadWorkspaceYAML(writeYaml('steps:\n' +
    '  p:\n    fix: { params: { image: proj, ghost: g } }\n    code: { params: { image: leak } }\n' +
    '  r:\n    fix: { params: { image: "" } }\n'));
  for (const [project, c, want] of [
    ['p', cfg, { fix: { image: 'proj', aux: '' }, review: { level: '1' } }],
    ['r', cfg, { fix: { image: '', aux: '' }, review: { level: '1' } }],
    ['q', cfg, { fix: { image: 'base', aux: '' }, review: { level: '1' } }],
    ['p', null, { fix: { image: 'base', aux: '' }, review: { level: '1' } }],
  ] as [string, WorkspaceConfig | null, Obj<Obj<string>>][]) {
    assert.deepStrictEqual(composeStepParams(lane, c, project), map2(want), `ComposeStepParams(${project}, cfg nil=${c === null})`);
  }
  assert.deepStrictEqual(stepParamSources('l', lane, cfg, 'p'), map2({
    fix: {
      image: { value: 'proj', source: 'steps.p.fix.params.image' },
      aux: { value: '', source: 'bundle l step fix params.aux' },
    },
    review: { level: { value: '1', source: 'bundle l step review params.level' } },
  }));
});

test('TestW78StaleParamKeys', () => {
  const dir = tempDir('b2-compose-lanes-');
  writeLane(dir, 'b', 'steps:\n  - id: fix\n    params: { image: base }\n  - id: code\n');
  const cfg = loadWorkspaceYAML(writeYaml('steps:\n  p:\n' +
    '    fix: { params: { image: x, ghost: y } }\n' +
    '    code: { models: [pi:c], params: { image: z } }\n' +
    '    nostep: { params: { image: w } }\n'));
  const stale = staleKeys(cfg, LaneSet.forWorkspace(dir, writeYaml('')));
  assert.deepStrictEqual(stale, ['steps.p.code.params.image', 'steps.p.fix.params.ghost', 'steps.p.nostep']);
});

// ---- w432_candidate_keys_test.go ----

test('TestW432EveryListIsKeyedByAStep', () => {
  for (const name of ['develop', 'micro', 'integrate', 'release', 'rehearse']) {
    for (const key of compose(shippedLane(name), null, 'p', ['pi:m'])!.keys()) {
      assert.ok(shippedLane(name).step(key) !== null, `${name} composes a list under ${key}, which is no step of the lane`);
    }
  }
});

test('TestW432TheDispatchingStepKeyGoverns', () => {
  const cfg = cfgOf({ models: { p: { verification: ['pi:judge'], 'full-gate': ['pi:gate'] } } });
  assert.deepStrictEqual(compose(shippedLane('develop'), cfg, 'p', null)!.get('verification'), ['pi:judge']);
  const inl = compose(shippedLane('integrate'), cfg, 'p', null)!;
  assert.deepStrictEqual(inl.get('full-gate'), ['pi:gate']);
  assert.notDeepStrictEqual(inl.get('collect'), ['pi:gate'], "full-gate's key governs full-gate alone");
});

test('TestW432StaleKeysLoadAndAreNamed', () => {
  const ws = writeYaml('steps:\n  e2e:\n    default: { models: [pi:d] }\n    defaults: { models: [pi:x] }\n    task: { models: [pi:t] }\n    verify-judge: { models: [pi:judge] }\n    root-cause: { models: [pi:a] }\n    fix: { models: [pi:f] }\n  b:\n    grilll: { models: [pi:g] }\n');
  const cfg = loadWorkspaceYAML(ws);
  const stale = staleKeys(cfg, new LaneSet(stepsDir(), ''));
  assert.equal(stale?.join(','), 'steps.b.grilll,steps.e2e.defaults,steps.e2e.root-cause,steps.e2e.verify-judge');
  assert.equal(bundlelessKey('verify-judge'), false, 'verify-judge is no key of its own any more');
  assert.ok(StaleKeyHint.includes('section "' + StaleKeySection + '"') && StaleKeyHint.includes('verification'));
  assert.deepStrictEqual(compose(shippedLane('develop'), cfg, 'e2e', null)!.get('verification'), ['pi:d'], 'a stale key governs nothing');
});

test('TestStaleKeyHintNamesTheUpgradeSection', () => {
  const doc = readFileSync(join(repoRoot, 'docs', 'upgrade.md'), 'utf8');
  const at = doc.indexOf('\n## ' + StaleKeySection + '\n');
  assert.ok(at >= 0, `docs/upgrade.md has no section ${StaleKeySection}`);
  let body = doc.slice(at + 1).slice(('## ' + StaleKeySection).length);
  const end = body.indexOf('\n## ');
  if (end >= 0) body = body.slice(0, end);
  const flat = body.split(/\s+/).filter((w) => w !== '').join(' ');
  for (const want of ['A per-step key must name `default`, `task` or a step of an installed lane', '`workspace yaml` row names each stale key']) {
    assert.ok(flat.includes(want), `the section does not say ${want}`);
  }
});

// ---- TS-only cases: Go behavior the Go tests above do not pin ----

test('composeStepParamsWithOverlay: a set overlay value governs a declared param; cleared, nil or undeclared ones do not', () => {
  const lane = laneOf(null, [step('fix', { params: { image: 'base', aux: '' } }), step('code')], 'l');
  const cfg = cfgOf({ params: { p: { fix: { image: 'proj' } } } });
  const ov: StepOverrides = { steps: {
    fix: { params: { image: { value: 'ov', by: 'u' }, aux: { value: 'gone', cleared: true }, ghost: { value: 'g' } } },
    code: { params: { image: { value: 'leak' } } },
  } };
  assert.deepStrictEqual(composeStepParamsWithOverlay(lane, cfg, 'p', ov), map2({ fix: { image: 'ov', aux: '' } }));
  assert.deepStrictEqual(composeStepParamsWithOverlay(lane, cfg, 'p', { steps: { fix: { params: { image: null } } } }), map2({ fix: { image: 'proj', aux: '' } }));
  assert.equal(composeStepParamsWithOverlay(null, cfg, 'p', ov), null);
  assert.equal(composeStepParams(laneOf(null, [step('code')]), cfg, 'p'), null, 'no step declares params');
  assert.equal(stepParamSources('l', laneOf(null, [step('code')]), cfg, 'p'), null);
});

test('stepModelSources labels every layer (and an inherited object key is no overlay step)', () => {
  const ov: StepOverrides = { steps: { t: { models: ['pi:ov/x'] }, bare: { models: [] } } };
  const v = stepModelSources(w286Lane(), null, 'p', null, ov, cat({ cheap: ['pi:host/cheap'] }))!;
  assert.deepStrictEqual(v, mapOf({
    t: { models: ['pi:ov/x'], source: 'step override', fromOverlay: true },
    own: { models: ['pi:lane/own'], source: 'bundle  step own model_candidates', fromOverlay: false },
    bare: { models: ['pi:lane/default'], source: 'bundle  defaults.model_candidates', fromOverlay: false },
  }));
  assert.equal(stepModelSources(null, null, 'p', null, ov, null), null);
  // a step whose id is an Object.prototype name looks up no overlay entry
  const proto = laneOf({ modelCandidates: ['pi:lane/default'] }, [step('constructor'), step('tostring')]);
  assert.deepStrictEqual(composeCandidates(proto, null, 'p', null, { steps: {} }, null), mapOf({ constructor: ['pi:lane/default'], tostring: ['pi:lane/default'] }));
  // an overlay of empty Models falls below; nothing below answers no list
  assert.equal(composeCandidates(bundleWith(null, [step('a')]), null, 'p', null, { steps: { a: { models: [] } } }, null), null);
});

test('a declared-empty step model_candidates (non-null) governs present-empty; null does not', () => {
  const fm = laneOf({ modelCandidates: ['pi:lane/default'] }, [step('s', { modelCandidates: [] }), step('n', { modelCandidates: null })]);
  assert.deepStrictEqual(resolveSteps('b', fm, null, 'p', null, null)!.map((r) => [r.models, r.modelsFrom]), [
    [[], 'bundle b step s model_candidates'],
    [['pi:lane/default'], 'bundle b defaults.model_candidates'],
  ]);
  // an empty catalog row governs nothing (the config parser refuses one, the composition still reads it so)
  assert.deepStrictEqual(taskModels(null, 'p', cat({ [DefaultTierName]: [] })), { list: null, from: '' });
  const bare = bundleWith(null, [step('a', { retiredTier: true })]);
  assert.equal(composeCandidates(bare, null, 'p', [], {}, cat({ cheap: ['pi:host/cheap'], [DefaultTierName]: [] })), null);
});

test('bundles: the named lane, a refused one, an absent name; every lane keyed by name (a shadowed user lane by its dir)', () => {
  const builtin = tempDir('b2-compose-bi-');
  writeLane(builtin, 'good', 'steps:\n  - id: fix\n');
  mkdirSync(join(builtin, 'bad'));
  writeFileSync(join(builtin, 'bad', 'workflow.yaml'), 'steps:\n  - { id: fix }\n');
  const ws = tempDir('b2-compose-ws-');
  const user = join(ws, '.polyforge', 'workflows');
  writeLane(user, 'good', 'steps:\n  - id: other\n');
  writeLane(user, 'mine', 'steps:\n  - id: own\n');
  const set = LaneSet.forWorkspace(builtin, ws);
  let r = bundles(set, 'good');
  assert.deepStrictEqual([...r.lanes.keys()], ['good']);
  assert.equal(r.lanes.get('good')!.dir, join(builtin, 'good'));
  assert.equal(r.bad.size, 0);
  r = bundles(set, 'bad');
  assert.equal(r.lanes.size, 0);
  assert.match(r.bad.get('bad')!.message, /^workflow lane .*bad refused \(/);
  r = bundles(set, 'nosuch');
  assert.equal(r.lanes.size + r.bad.size, 0);
  r = bundles(set, '');
  assert.deepStrictEqual([...r.lanes.keys()].sort(), ['good', 'mine']);
  assert.deepStrictEqual([...r.bad.keys()].sort(), ['bad', join(user, 'good')].sort());
  assert.ok(r.bad.get(join(user, 'good'))!.message.includes('WFC-122'));
});
