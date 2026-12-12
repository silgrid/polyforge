// Go↔TS cross-implementation test of the model-candidate composition
// (polyforge#286 dev.29 B2), against frozen Go answers. The vectors in
// conformance/tables/b2-compose-xval-vectors.json were frozen from
// conformance/go/b2composexval at 7b0efeb9 (the tool is deleted with the Go
// pf; polyforge#316 dropped the ops that named the capability tier, see the
// table's "method"): the Go pf's own exported API (workflow.Load, workspace.Load,
// ComposeCandidatesWithTier, ComposeCandidates, StepModelSourcesWithTier,
// ResolveSteps + Harnesses, ComposeStepParams(+WithOverlay),
// StepParamSources, TaskModels, Bundles, NormalizeModels,
// MissingTaskModelsError, IsPlaceholder) answered operations over a fixture
// tree — a snapshot of the built-in lanes under workflows/ and the synthetic
// lanes, workspace yaml files, user lanes and Host catalogs this test used to
// write — which the table carries and this test writes into its temp dir.
// TS answers every frozen operation over that tree, and every answer (lists,
// nil-vs-empty, source labels, refusal texts) must equal Go's,
// with the temp root read as <root>. The table is deduplicated (its "method"
// says how): an op's inputs and answer are indices into pools of distinct
// values, resolved here before the comparison.

import { tempDir } from './config-helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { repoRoot } from '../../contract/scripts/gen-contract.ts';
import {
  bundles, composeCandidates, composeStepParams, composeStepParamsWithOverlay, isPlaceholder,
  missingTaskModelsError, normalizeModels, resolveSteps, stepModelSources, stepParamSources, stepResolutionHarnesses,
  taskModels, type StepResolution,
} from '../src/config/compose.ts';
import { loadWorkspaceYAML, type WorkspaceConfig } from '../../workspace/src/config/wsyaml.ts';
import { LaneSet, load, type Lane, type LoadResult } from '../../pf-core/src/workflow/index.ts';
import { StepOverrides } from '../../execution/src/capsule/overrides.ts';
import { decode } from '../../contract/index.ts';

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
  const task = taskModels(cfg, project, catalog);
  return {
    lane_errors: laneErrors,
    lists: obj(composeCandidates(fm, cfg, project, manual, ov, catalog)),
    plain: obj(composeCandidates(fm, cfg, project, manual, {}, null)),
    sources: obj(stepModelSources(fm, cfg, project, manual, ov, catalog), (s) => ({ models: s.models, source: s.source, from_overlay: s.fromOverlay })),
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

// ---- the frozen vectors ----

interface Table {
  tree: { path: string; type: 'dir' | 'file'; mode: string; text?: string }[];
  /** the pools an op's manual / overlay / catalog index */
  inputs: { manuals: unknown[]; overlays: unknown[]; catalogs: unknown[] };
  /** per compose answer field, the pool its index names */
  parts: Obj<unknown[]>;
  /** the distinct Go answers an op's go indexes */
  answers: Answer[];
  /** an op's tier_steps: the steps a tier governed in Go's answer (polyforge#316), deleted from it and from the TS answer */
  groups: { name: string; ops: { op: Op & Obj<unknown>; go: number; tier_steps?: string[] }[] }[];
}

const table = JSON.parse(readFileSync(join(repoRoot, 'conformance', 'tables', 'b2-compose-xval-vectors.json'), 'utf8')) as Table;
const ROOT = '<root>';
const root = realpathSync(tempDir('b2-cx-'));
for (const e of table.tree) {
  const p = join(root, e.path);
  if (e.type === 'dir') mkdirSync(p);
  // the frozen lanes still declare the retired protected_stop key; the loader refuses it now
  else writeFileSync(p, (e.text ?? '').replace(/^\s*protected_stop: .*\n/gm, ''));
  chmodSync(p, parseInt(e.mode, 8));
}

/** pool[i], refusing an index the pool does not hold. */
function pick<T>(pool: T[], i: unknown, what: string): T {
  assert.ok(Number.isInteger(i) && (i as number) >= 0 && (i as number) < pool.length, `${what} index ${String(i)} out of range`);
  return pool[i as number]!;
}

const inputPools: [keyof Op, unknown[]][] = [['manual', table.inputs.manuals], ['overlay', table.inputs.overlays], ['catalog', table.inputs.catalogs]];
const expandOp = (o: Op & Obj<unknown>): Op => {
  const r: Obj<unknown> = { ...o };
  for (const [k, pool] of inputPools) if (k in r) r[k] = pick(pool, r[k], k);
  return r as unknown as Op;
};
const expandAnswer = (i: number): Answer => {
  const a: Answer = { ...pick(table.answers, i, 'answer') };
  for (const [k, pool] of Object.entries(table.parts)) if (k in a) a[k] = pick(pool, a[k], k);
  return a;
};
const groups = table.groups.map(({ name, ops }) => ({
  name,
  vectors: ops.map(({ op, go, tier_steps }) => ({ op: expandOp(op), go: expandAnswer(go), tierSteps: tier_steps ?? [] })),
}));

/** a compose answer without the named steps (lists, plain, sources and resolve), as the table stores Go's. */
function withoutSteps(a: Answer, steps: string[]): Answer {
  if (steps.length === 0) return a;
  const out: Answer = { ...a };
  for (const k of ['lists', 'plain', 'sources']) {
    const m = out[k];
    if (m !== null && typeof m === 'object') out[k] = Object.fromEntries(Object.entries(m as Obj<unknown>).filter(([st]) => !steps.includes(st)));
  }
  if (Array.isArray(out.resolve)) out.resolve = (out.resolve as Answer[]).filter((r) => !steps.includes(r.step as string));
  return out;
}

/** Every string in v, keys included, with from replaced by to; anything but a string, an array or a plain object is kept as it is. */
function swap(v: unknown, from: string, to: string): unknown {
  if (typeof v === 'string') return v.replaceAll(from, to);
  if (Array.isArray(v)) return v.map((x) => swap(x, from, to));
  if (v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k.replaceAll(from, to), swap(x, from, to)]));
  }
  return v;
}

for (const { name, vectors } of groups) {
  test(`Go↔TS (frozen Go answers): ${name} (${vectors.length} ops)`, { timeout: 120_000 }, () => {
    assert.ok(vectors.length > 0, 'an empty group');
    const bad: string[] = [];
    for (const { op, go, tierSteps } of vectors) {
      const ts = withoutSteps(swap(tsRun(swap(op, ROOT, root) as Op), root, ROOT) as Answer, tierSteps);
      if (!isDeepStrictEqual(ts, go)) bad.push(`op ${JSON.stringify(op)}\n  go: ${JSON.stringify(go)}\n  ts: ${JSON.stringify(ts)}`);
    }
    assert.equal(bad.length, 0, `${bad.length}/${vectors.length} answers differ; first:\n${bad.slice(0, 3).join('\n')}`);
  });
}

const goAnswers = groups.flatMap((g) => g.vectors.map((v) => v.go));

test('Go↔TS: the corpus reaches every level of the chain', { timeout: 120_000 }, () => {
  const composed = goAnswers.filter((a) => 'lists' in a);
  const labels = new Set(composed.flatMap((a) => Object.values((a.sources as Obj<{ source: string }> | null) ?? {}).map((s) => s.source)));
  for (const re of [
    /^step override$/, /^pf submit --models$/, /^steps\.p\.[\w-]+\.models$/, /^steps\.p\.default\.models$/, /^step_tiers\.default$/,
    /^bundle {2}step \S+ model_candidates$/, /^bundle {2}defaults\.model_candidates$/, /^$/,
  ]) assert.ok([...labels].some((l) => re.test(l)), `no source label matches ${re}`);
  assert.ok(goAnswers.some((a) => typeof a.cfg_err === 'string'), 'a refused yaml');
  assert.ok(goAnswers.some((a) => typeof a.harness_err === 'string'), 'a harness refusal');
  assert.ok(goAnswers.some((a) => 'lists' in a && a.lists === null), 'a lane where no list applies');
  assert.ok(groups.some((g) => g.vectors.some((v) => v.tierSteps.length === 0 && 'lists' in v.go)), 'a compose op no tier touched');
  assert.ok(goAnswers.some((a) => a.params_ov !== null && !isDeepStrictEqual(a.params_ov, a.params)), 'an overlay param that governs');
});
