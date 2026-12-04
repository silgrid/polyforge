// Go↔TS cross-implementation test of the model-candidate composition
// (polyforge#286 dev.29 B2). The Go half is conformance/go/b2composexval:
// the Go pf's own exported API (workflow.Load, workspace.Load,
// ComposeCandidatesWithTier, ComposeCandidates, StepModelSourcesWithTier,
// ResolveSteps + Harnesses, ComposeStepParams(+WithOverlay),
// StepParamSources, TaskModels, Bundles, NormalizeModels,
// MissingTaskModelsError, IsPlaceholder), built once per run. Both sides
// answer the same operations over the same files — the real built-in lanes
// under workflows/ and synthetic lanes, workspace yaml files, Host catalogs
// and step overlays this test writes into its temp dir — and every answer
// (lists, nil-vs-empty, source labels, fallbacks, refusal texts) must be
// identical. Skipped, visibly, only when `go` is not on PATH.

import { tempDir } from './config-helpers.ts';
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { repoRoot } from '../scripts/gen-contract.ts';
import {
  bundles, composeCandidates, composeCandidatesWithTier, composeStepParams, composeStepParamsWithOverlay, isPlaceholder,
  missingTaskModelsError, normalizeModels, resolveSteps, stepModelSourcesWithTier, stepParamSources, stepResolutionHarnesses,
  taskModels, type StepResolution,
} from '../src/config/compose.ts';
import { FileName, loadWorkspaceYAML, type WorkspaceConfig } from '../src/config/wsyaml.ts';
import { CodeDefinitionMissing, ContractVersion, LaneSet, laneDirs, load, type Lane, type LoadResult } from '../src/workflow/index.ts';
import { StepOverrides } from '../src/capsule/overrides.ts';
import { decode } from '../src/contract/index.ts';

const goBin = spawnSync('go', ['version'], { encoding: 'utf8' }).status === 0;
const env = { HOME: join(tempDir('b2-cx-h-'), 'home'), XDG_CONFIG_HOME: tempDir('b2-cx-x-'), POLYFORGE_DATA_DIR: tempDir('b2-cx-d-') };
mkdirSync(env.HOME, { recursive: true });

type Obj<T> = Record<string, T>;
type Answer = Obj<unknown>;

interface Op {
  op: string;
  lane?: string;
  ws?: string;
  project?: string;
  bundle?: string;
  manual?: string[] | null;
  overlay?: unknown;
  catalog?: Obj<string[]> | null;
  builtin?: string;
  models?: string[] | null;
  candidate?: string;
  step?: string;
  from?: string;
}

// ---- the TS side of every op ----

const laneCache = new Map<string, LoadResult>();
const loadCached = (dir: string): LoadResult => {
  let r = laneCache.get(dir);
  if (r === undefined) laneCache.set(dir, (r = load(dir)));
  return r;
};

const obj = <V>(m: ReadonlyMap<string, V> | null, f: (v: V) => unknown = (v) => v): Obj<unknown> | null =>
  m === null ? null : Object.fromEntries([...m].map(([k, v]) => [k, f(v)]));

function resolution(r: StepResolution): Answer {
  const out: Answer = { project: r.project, bundle: r.bundle, step: r.step, models: r.models, models_from: r.modelsFrom };
  try {
    out.harnesses = stepResolutionHarnesses(r);
  } catch (e) {
    out.harness_err = (e as Error).message;
  }
  return out;
}

function tsCompose(o: Op): Answer {
  let fm: Lane | null = null;
  let laneErrors = 0;
  if (o.lane) {
    const r = loadCached(o.lane);
    fm = r.lane;
    laneErrors = r.errors.length;
  }
  let cfg: WorkspaceConfig | null = null;
  if (o.ws) {
    try {
      cfg = loadWorkspaceYAML(o.ws);
    } catch (e) {
      return { lane_errors: laneErrors, cfg_err: (e as Error).message };
    }
  }
  const ov = o.overlay === undefined ? {} : decode(StepOverrides, JSON.stringify(o.overlay));
  const project = o.project ?? '';
  const bundle = o.bundle ?? '';
  const manual = o.manual ?? null;
  const catalog = o.catalog === undefined || o.catalog === null ? null : new Map(Object.entries(o.catalog));
  const { lists, fallbacks } = composeCandidatesWithTier(fm, cfg, project, manual, ov, catalog);
  const task = taskModels(cfg, project, catalog);
  return {
    lane_errors: laneErrors,
    lists: obj(lists),
    fallbacks: fallbacks === null ? null : fallbacks.map((f) => ({ step: f.step, tier: f.tier, reason: f.reason, next_source: f.nextSource, scope: f.scope })),
    plain: obj(composeCandidates(fm, cfg, project, manual)),
    sources: obj(stepModelSourcesWithTier(fm, cfg, project, manual, ov, catalog), (s) => ({
      models: s.models, source: s.source, from_overlay: s.fromOverlay, tier_governs: s.tierGoverns, tier_fallback: s.tierFallback,
    })),
    resolve: resolveSteps(bundle, fm, cfg, project, manual, catalog)?.map(resolution) ?? null,
    params: obj(composeStepParams(fm, cfg, project), (m) => obj(m)),
    params_ov: obj(composeStepParamsWithOverlay(fm, cfg, project, ov), (m) => obj(m)),
    param_sources: obj(stepParamSources(bundle, fm, cfg, project), (m) => obj(m, (p) => ({ value: p.value, source: p.source }))),
    task: { list: task.list, from: task.from },
  };
}

function tsRun(o: Op): Answer {
  switch (o.op) {
    case 'compose':
      return tsCompose(o);
    case 'bundles': {
      let r: ReturnType<typeof bundles>;
      try {
        r = bundles(LaneSet.forWorkspace(o.builtin ?? '', o.ws ?? ''), o.bundle ?? '');
      } catch (e) {
        return { err: (e as Error).message };
      }
      return { lanes: obj(r.lanes, (l) => ({ name: l.name, dir: l.dir, steps: l.steps.length })), bad: obj(r.bad, (e) => e.message) };
    }
    case 'normalize':
      try {
        return { models: normalizeModels(o.models ?? null), err: null };
      } catch (e) {
        return { models: null, err: (e as Error).message };
      }
    case 'missing':
      return { err: missingTaskModelsError(o.project ?? '').message };
    case 'placeholder':
      return { is: isPlaceholder(o.candidate ?? '') };
    case 'harnesses':
      return resolution({ project: o.project ?? '', bundle: o.bundle ?? '', step: o.step ?? '', models: o.models ?? null, modelsFrom: o.from ?? '' });
  }
  return { unknown_op: o.op };
}

// ---- fixtures ----

const root = tempDir('b2-cx-');
let seq = 0;
const fresh = (prefix: string) => {
  const d = join(root, `${prefix}-${seq++}`);
  mkdirSync(d, { recursive: true });
  return d;
};

/** A lane workflow.yaml (header + body), definitions left missing: the lane loads as far as it reads. */
function rawLane(name: string, body: string): string {
  const dir = join(fresh('lanes'), name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'workflow.yaml'), `contract: ${ContractVersion}\nname: ${name}\ndescription: test lane ${name}\n` + body);
  return dir;
}

/** workflowtest.WriteLane: header + body with every missing definition filled in. */
function validLane(laneRoot: string, name: string, body: string): string {
  const dir = join(laneRoot, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'workflow.yaml'), `contract: ${ContractVersion}\nname: ${name}\ndescription: test lane ${name}\n` + body);
  for (const e of load(dir).errors) {
    if (e.code !== CodeDefinitionMissing) continue;
    const id = e.file.slice(e.file.lastIndexOf('/') + 1).replace(/\.md$/, '');
    mkdirSync(dirname(e.file), { recursive: true });
    writeFileSync(e.file, `---\nname: ${id}\ndescription: test definition ${id}\n---\n\nRun ${id}.\n`);
  }
  return dir;
}

function yamlWS(content: string): string {
  const ws = fresh('ws');
  writeFileSync(join(ws, FileName), content);
  return ws;
}

const flowList = (l: string[]) => '[' + l.join(', ') + ']';
const flowParams = (p: Obj<string>) => '{ ' + Object.entries(p).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join(', ') + ' }';

interface Entry {
  models?: string[];
  params?: Obj<string>;
}

function stepsYaml(projects: Obj<Obj<Entry>>, tiers: Obj<Obj<string[]>> | null): string {
  let y = '';
  if (Object.keys(projects).length > 0) {
    y += 'steps:\n';
    for (const [p, entries] of Object.entries(projects)) {
      y += `  ${p}:\n`;
      for (const [id, e] of Object.entries(entries)) {
        const parts: string[] = [];
        if (e.models !== undefined) parts.push('models: ' + flowList(e.models));
        if (e.params !== undefined) parts.push('params: ' + flowParams(e.params));
        y += `    ${id}: { ${parts.join(', ')} }\n`;
      }
    }
  }
  if (tiers !== null) {
    y += 'tiers:\n';
    for (const [p, ts] of Object.entries(tiers)) {
      y += `  ${p}:\n`;
      for (const [t, l] of Object.entries(ts)) y += `    ${t}: { models: ${flowList(l)} }\n`;
    }
  }
  return y;
}

/** The workspace yaml variants of one lane, keyed by its steps and params. */
function yamlVariants(lane: Lane | null): string[] {
  const steps = lane?.steps ?? [];
  const full: Obj<Entry> = { default: { models: ['pi:ws/default', 'claude:ws-default'] } };
  steps.forEach((s, i) => {
    const e: Entry = {};
    if (i % 2 === 0) e.models = ['pi:ws/step-' + s.id];
    if (i === 1) e.models = [];
    if (s.params !== null && s.params.size > 0) {
      e.params = { ghost: 'g' };
      for (const name of s.params.keys()) e.params[name] = 'proj-' + name;
    }
    if (e.models !== undefined || e.params !== undefined) full[s.id] = e;
  });
  const q: Obj<Entry> = { task: { models: ['pi:q/task'] } };
  if (steps[0]) q[steps[0].id] = { models: ['claude:q-first'] };
  const paramsOnly: Obj<Entry> = {};
  for (const s of steps) {
    if (s.params !== null && s.params.size > 0) paramsOnly[s.id] = { params: Object.fromEntries([...s.params.keys()].map((n) => [n, ''])) };
  }
  if (Object.keys(paramsOnly).length === 0) paramsOnly.task = { models: ['pi:t/only'] };
  return [
    '',
    yamlWS('# comments only\n'),
    yamlWS(stepsYaml({ p: full, q }, { p: { cheap: ['pi:ws/cheap'], mid: [], lanecheap: ['pi:ws/lanecheap'], ph: ['pi:example-ws'] } })),
    yamlWS(stepsYaml({ p: { default: { models: [] } } }, { p: { mid: ['pi:ws/mid'] } })),
    yamlWS(stepsYaml({}, { p: { cheap: ['pi:ws/cheap-only'] } })),
    yamlWS(stepsYaml({ p: paramsOnly }, null)),
  ];
}

const catalogs: (Obj<string[]> | null)[] = [
  null,
  {},
  { default: ['pi:host/default'], cheap: ['pi:host/cheap', 'claude:host-cheap'], mid: ['pi:host/mid'], main: ['pi:host/main'], empty: [], lanecheap: ['pi:host/lanecheap'], ph: ['pi:host/ph'] },
  { main: ['pi:host/main'], cheap: ['pi:host/cheap'] },
  // empty rows (the config parser refuses one; the composition must still read them as governing nothing)
  { default: [], cheap: [], mid: [], main: [] },
];

/** A step overlay over the lane's steps, every aspect kind cycled from offset. */
function overlayFor(lane: Lane | null, offset: number): unknown {
  const steps: Obj<unknown> = { 'not-a-step': { tier: 'main' }, 'null-entry': null };
  (lane?.steps ?? []).forEach((s, i) => {
    let e: Obj<unknown> | null;
    switch ((i + offset) % 8) {
      case 0: e = { models: ['pi:ov/' + s.id], tier: 'main', models_by: 'u' }; break;
      case 1: e = { tier: 'main', tier_by: 'u' }; break;
      case 2: e = { tier: 'nosuch' }; break;
      case 3: e = { tier: 'default' }; break;
      case 4: e = { tier: 'empty' }; break;
      case 5: e = { tier: 'main', tier_cleared: true }; break;
      case 6: e = { models: [], tier: 'cheap' }; break;
      default: e = null;
    }
    if (s.params !== null && s.params.size > 0) {
      const names = [...s.params.keys()];
      const params: Obj<unknown> = { ghost: { value: 'g' } };
      params[names[0]!] = { value: 'ov-' + names[0], by: 'u' };
      if (names[1] !== undefined) params[names[1]] = { value: 'gone', cleared: true };
      if (names[2] !== undefined) params[names[2]] = null;
      e = { ...(e ?? {}), params };
    }
    steps[s.id] = e;
  });
  return { steps };
}

const manuals: (string[] | null)[] = [null, ['pi:m/x', 'claude:m-y']];
const projects = ['p', 'q', 'unlisted'];

function composeOps(laneDir: string, bundle: string): Op[] {
  const lane = laneDir === '' ? null : loadCached(laneDir).lane;
  const ops: Op[] = [];
  const overlays = [undefined, overlayFor(lane, 0), overlayFor(lane, 3)];
  for (const ws of yamlVariants(lane)) {
    for (const catalog of catalogs) {
      for (const manual of manuals) {
        for (const overlay of overlays) {
          for (const project of projects) ops.push({ op: 'compose', lane: laneDir, ws, project, bundle, manual, overlay, catalog });
        }
      }
    }
  }
  // a declared-empty --models list is none
  ops.push({ op: 'compose', lane: laneDir, ws: '', project: 'p', bundle, manual: [], catalog: catalogs[2]! });
  return ops;
}

// the built-in lanes
const builtinRoot = join(repoRoot, 'workflows');
const builtinOps: Op[] = [];
for (const dir of laneDirs(builtinRoot)) builtinOps.push(...composeOps(dir, dir.slice(dir.lastIndexOf('/') + 1)));

// synthetic lanes
const synthetic: [string, string][] = [
  ['tierprec', 'defaults:\n  model_candidates: [pi:prov/lane-default]\n  tiers: { lanecheap: [pi:prov/lane-cheap] }\nsteps:\n  - id: pl\n    model_candidates: [pi:prov/lane-step]\n  - id: pt\n    model_tier: lanecheap\n  - id: yt\n    model_tier: yamlcheap\n  - id: def\n'],
  ['w286', 'defaults:\n  model_candidates: [pi:lane/default]\n  tiers: { cheap: [pi:lane/cheap], mid: [pi:example-gateway/model-mid] }\nsteps:\n  - id: t\n    model_tier: cheap\n  - id: m\n    model_tier: mid\n  - id: own\n    model_candidates: [pi:lane/own]\n  - id: bare\n'],
  ['edge', 'defaults:\n  tiers: { cheap: [], ph: [pi:example-a, claude:example-b] }\nsteps:\n  - id: constructor\n    model_tier: cheap\n  - id: empty-own\n    model_candidates: []\n  - id: ph-own\n    model_candidates: [pi:example-x]\n  - id: mixed\n    model_candidates: [pi:example-x, pi:real/y]\n  - id: phtier\n    model_tier: ph\n  - id: fix\n    params: { image: base, aux: "", level: "1" }\n  - id: review\n    params: { level: "1" }\n'],
  ['nosteps', 'defaults:\n  model_candidates: [pi:a]\n'],
  ['nodefaults', 'steps:\n  - id: a\n  - id: b\n    model_tier: cheap\n  - id: c\n    model_candidates: [claude:c]\n'],
  ['bare', 'steps:\n  - id: a\n  - id: b\n    model_tier: cheap\n'],
];
const syntheticOps: Op[] = [];
for (const [name, body] of synthetic) syntheticOps.push(...composeOps(rawLane(name, body), name));
// no lane, an unreadable lane, a workspace yaml the loader refuses
syntheticOps.push(...composeOps('', 'none'));
syntheticOps.push({ op: 'compose', lane: join(root, 'no-such-lane'), ws: '', project: 'p', bundle: 'x', catalog: catalogs[2]! });
for (const bad of ['steps: [a]\n', 'steps:\n  p:\n    fix: { models: [glm] }\n', 'tiers:\n  p:\n    cheap: [pi:a]\n', 'integrate: {}\n', 'steps:\n  p:\n    fix: { models: [pi:a, pi: a] }\n']) {
  syntheticOps.push({ op: 'compose', lane: join(builtinRoot, 'develop'), ws: yamlWS(bad), project: 'p', bundle: 'develop' });
}

// the w286 level matrix: every on/off combination of the six yaml/catalog levels
const w286Dir = rawLane('w286m', synthetic[1]![1]);
const w286Ops: Op[] = [];
const w286Overlay = { steps: { t: { models: ['pi:ov/chain'], tier: 'main' }, bare: { tier: 'main' }, own: { tier: 'default' }, m: { tier: 'nosuch' } } };
for (let bits = 0; bits < 64; bits++) {
  const on = (i: number) => (bits & (1 << i)) !== 0;
  const pm: Obj<Entry> = {};
  if (on(0)) for (const s of ['t', 'm', 'own', 'bare']) pm[s] = { models: ['pi:ws/step-' + s] };
  if (on(2)) pm.default = { models: ['pi:ws/default'] };
  const tiers = on(1) ? { p: { cheap: ['pi:ws/cheap'], mid: ['pi:ws/mid'] } } : null;
  const ws = Object.keys(pm).length === 0 && tiers === null ? '' : yamlWS(stepsYaml(Object.keys(pm).length > 0 ? { p: pm } : {}, tiers));
  const catalog: Obj<string[]> = { unused: ['pi:host/unused'], main: ['pi:host/main'] };
  if (on(3)) catalog.cheap = ['pi:host/cheap', 'claude:host-cheap'];
  if (on(4)) catalog.mid = ['pi:host/mid'];
  if (on(5)) catalog.default = ['pi:host/default'];
  for (const manual of manuals) {
    for (const overlay of [undefined, w286Overlay]) w286Ops.push({ op: 'compose', lane: w286Dir, ws, project: 'p', bundle: 'lane', manual, overlay, catalog });
  }
}

// the leaf functions
const leafOps: Op[] = [];
for (const models of [
  null, [], [' pi:a/x ', 'claude: claude-opus-5-5'], ['pi:a/x:low', 'pi:a/x : high', 'pi:a/x'], ['pi:a', ''], ['pi:a', '  '], ['pi:a', '\u00a0\u3000'],
  ['pi:a', 'pi:b', ' pi: a'], ['example-gateway/model-a'], ['codex:gpt-6'], ['claude:'], ['pi:a:off', 'claude:m:off'], ['pi:a:high', 'pi: a : high'],
  ['pi:a:b:high'], ['pi:a:low:high'], ['\u00a0pi:x\u0085'], ['claude:x:minimal'], ['pi:example-x', 'claude:example-y:max'], [':x'], ['pi::'],
]) leafOps.push({ op: 'normalize', models });
for (const project of ['demo', 'we"ird', '', 'p\tq', '中文']) leafOps.push({ op: 'missing', project });
for (const candidate of ['pi:example-gateway/model-a', 'claude:example-x', 'pi:prov/example-not-a-prefix', 'nope', 'pi:example', 'pi: example-x : high', 'codex:example-x', 'pi:Example-x', 'claude:example-x:off', '']) {
  leafOps.push({ op: 'placeholder', candidate });
}
for (const [models, from] of [
  [null, 'none'], [[], 'empty'], [['pi:a', 'claude:b', 'pi:c'], 'x'], [['pi:a', 'x/y'], 'test'], [['claude:m:off'], 'bad effort'], [['claude:a', 'claude:b'], 'one'],
] as [string[] | null, string][]) leafOps.push({ op: 'harnesses', project: 'p', bundle: 'b', step: 's', models, from });

// Bundles over the real built-in lanes with user lanes (one shadowing a built-in), and over synthetic roots
const userWS = fresh('userws');
const userRoot = join(userWS, '.polyforge', 'workflows');
validLane(userRoot, 'develop', 'steps:\n  - id: fix\n');
validLane(userRoot, 'mine', 'steps:\n  - id: own\n');
mkdirSync(join(userRoot, 'broken'), { recursive: true });
writeFileSync(join(userRoot, 'broken', 'workflow.yaml'), 'steps:\n  - { id: x }\n');
const synthBuiltin = fresh('builtin');
validLane(synthBuiltin, 'good', 'steps:\n  - id: fix\n');
mkdirSync(join(synthBuiltin, 'bad'));
writeFileSync(join(synthBuiltin, 'bad', 'workflow.yaml'), 'steps:\n  - { id: fix }\n');
const notADir = join(fresh('file'), 'lanes');
writeFileSync(notADir, 'x');
const bundleOps: Op[] = [];
for (const bundle of ['', 'develop', 'mine', 'broken', 'nosuch', 'epic']) {
  bundleOps.push({ op: 'bundles', builtin: builtinRoot, ws: userWS, bundle });
  bundleOps.push({ op: 'bundles', builtin: builtinRoot, ws: '', bundle });
}
for (const bundle of ['', 'good', 'bad']) bundleOps.push({ op: 'bundles', builtin: synthBuiltin, ws: userWS, bundle });
bundleOps.push({ op: 'bundles', builtin: join(root, 'no-such-root'), ws: '', bundle: '' });
bundleOps.push({ op: 'bundles', builtin: notADir, ws: '', bundle: '' });
bundleOps.push({ op: 'bundles', builtin: '', ws: userWS, bundle: '' });

const groups: [string, Op[]][] = [
  ['the built-in lanes under workflows/', builtinOps],
  ['synthetic lanes, no lane, an unreadable lane, refused yaml', syntheticOps],
  ['the w286 level matrix (64 level combinations)', w286Ops],
  ['NormalizeModels, MissingTaskModelsError, IsPlaceholder, Harnesses', leafOps],
  ['Bundles', bundleOps],
];

// ---- the Go side ----

let goAnswers: Answer[] = [];

before(() => {
  if (!goBin) return;
  const dir = tempDir('b2-cx-bin-');
  const tool = join(dir, 'b2composexval');
  const b = spawnSync('go', ['build', '-o', tool, './conformance/go/b2composexval'], { cwd: repoRoot, env: { ...process.env, GOWORK: 'off' }, encoding: 'utf8' });
  assert.equal(b.status, 0, `go build b2composexval: ${b.stderr}`);
  const all = groups.flatMap(([, ops]) => ops);
  const r = spawnSync(tool, [], { input: JSON.stringify(all), env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 1 << 30 });
  assert.equal(r.status, 0, `b2composexval: ${r.stderr}`);
  goAnswers = JSON.parse(r.stdout) as Answer[];
  assert.equal(goAnswers.length, all.length);
});

let offset = 0;
for (const [name, ops] of groups) {
  const start = offset;
  offset += ops.length;
  test(`Go↔TS: ${name} (${ops.length} ops)`, { skip: goBin ? false : 'go is not on PATH: the Go side cannot be built' }, () => {
    const bad: string[] = [];
    ops.forEach((o, i) => {
      const ts = tsRun(o);
      const go = goAnswers[start + i];
      if (!isDeepStrictEqual(ts, go)) bad.push(`op ${JSON.stringify(o)}\n  go: ${JSON.stringify(go)}\n  ts: ${JSON.stringify(ts)}`);
    });
    assert.equal(bad.length, 0, `${bad.length}/${ops.length} answers differ; first:\n${bad.slice(0, 3).join('\n')}`);
  });
}

test('Go↔TS: the corpus reaches every level of the chain', { skip: goBin ? false : 'go is not on PATH' }, () => {
  const composed = goAnswers.filter((a) => 'lists' in a);
  const reasons = new Set(composed.flatMap((a) => ((a.fallbacks as { reason: string }[] | null) ?? []).map((f) => f.reason)));
  assert.deepStrictEqual([...reasons].sort(), ['empty', 'missing']);
  const labels = new Set(composed.flatMap((a) => Object.values((a.sources as Obj<{ source: string }> | null) ?? {}).map((s) => s.source)));
  for (const re of [
    /^step override$/, /^step override tier main$/, /^pf submit --models$/, /^steps\.p\.[\w-]+\.models$/, /^steps\.p\.default\.models$/,
    /^tiers\.p\.\w+\.models$/, /^step_tiers\.default$/, /^step_tiers\.(cheap|mid)$/, /^bundle {2}step \S+ model_tier \S+ \(defaults\.tiers\)$/,
    /^bundle {2}step \S+ model_candidates$/, /^bundle {2}defaults\.model_candidates$/, /^$/,
  ]) assert.ok([...labels].some((l) => re.test(l)), `no source label matches ${re}`);
  assert.ok(goAnswers.some((a) => typeof a.cfg_err === 'string'), 'a refused yaml');
  assert.ok(goAnswers.some((a) => typeof a.harness_err === 'string'), 'a harness refusal');
  assert.ok(goAnswers.some((a) => a.lists === null && Array.isArray(a.fallbacks) && a.sources !== null), 'fallbacks over a lane where no list applies');
  assert.ok(goAnswers.some((a) => a.params_ov !== null && !isDeepStrictEqual(a.params_ov, a.params)), 'an overlay param that governs');
});
