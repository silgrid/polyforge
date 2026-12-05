// overrides-xval.test.ts — gate G4 for pending-step-overrides.json and the
// overlay merge (polyforge#286 dev.29 D1a; Go: runtime/stepoverrides.go):
// the daemon-local pending record of a work item no job holds, both
// directions, plus Go-computed vectors of MergedStepOverrides and
// StepParamsOfAttrs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { marshal } from '@polyforge/pf-core/contract';
import { StepOverride, StepOverrides, writeStepOverrides } from '@polyforge/pf-core/capsule';
import {
  applyStepOverrideTurn, mergedStepOverrides, newRuntimeCore, pendingOverridesFile, pendingStepOverrides, readPendingOverrides,
  stepParamsOfAttrs, writePendingOverrides, type OverrideChange, type RuntimeCore,
} from '../../src/runtime/state/index.ts';
import { goRun } from './goxval.ts';
import { fakeHub } from './hub.ts';
import { tmp } from './tmp.ts';

function core(dataDir: string): RuntimeCore {
  return newRuntimeCore({ dataDir }, fakeHub());
}

/** The TS side's clock: a ticking pinned one, so the record Go reads back is the same bytes every run. */
let tick = 0;
const tsNow = () => new Date(Date.UTC(2026, 11, 4, 12) + tick++);

const noPush = async () => {
  throw new Error('no push expected for a work item no job holds');
};

/** A sealed capsule whose overlay carries a chain and a param for step "check". */
function sealedScene(): string {
  const dir = tmp();
  mkdirSync(join(dir, 'runtime-state'), { recursive: true });
  writeFileSync(
    join(dir, 'runtime-state', 'step-overrides.json'),
    JSON.stringify({ steps: { check: { models: ['pi:sealed'], models_by: 'o', models_at: '2026-01-01T00:00:00Z', params: { depth: { value: '3', by: 'o', at: '2026-01-01T00:00:00Z' } } } } }),
  );
  return dir;
}

/** The Go tool's OverrideChange wire shape of a TS change. */
function wire(wi: string, ch: OverrideChange): Record<string, unknown> {
  return {
    wi, step: ch.step, operator: ch.operator, models: ch.models ?? null, clear_models: !!ch.clearModels, skip: ch.skip ?? null,
    param: ch.param ?? null, clear_param: ch.clearParam ?? '', tier: ch.tier ?? '', clear_tier: !!ch.clearTier, sealed_dir: ch.sealedDir ?? '',
  };
}

/** One change of every kind on two work items, repeats and no-op clears included. */
function changes(sealed: string): Array<[string, OverrideChange]> {
  return [
    ['wi_a', { step: 'build', operator: 'ann', models: ['pi:m1', 'claude:<m2>&'] }],
    ['wi_a', { step: 'build', operator: 'ann', models: ['pi:m1', 'claude:<m2>&'] }],
    ['wi_a', { step: 'build', operator: 'bob', tier: 'strong' }],
    ['wi_a', { step: 'check', operator: 'bob', skip: true }],
    ['wi_a', { step: 'check', operator: 'bob', skip: false }],
    ['wi_a', { step: 'build', operator: 'cy', param: { name: 'depth', value: '' } }],
    ['wi_a', { step: 'build', operator: 'cy', clearParam: 'depth' }],
    ['wi_a', { step: 'build', operator: 'cy', clearParam: 'never-set' }],
    ['wi_a', { step: 'build', operator: 'dee', clearTier: true }],
    ['wi_a', { step: 'build', operator: 'dee', clearModels: true }],
    ['wi_b', { step: 'check', operator: 'eve', clearModels: true, sealedDir: sealed }],
    ['wi_b', { step: 'check', operator: 'eve', clearParam: 'depth', sealedDir: sealed }],
    ['wi_b', { step: 'check', operator: 'eve', clearModels: true }],
    ['wi_b', { step: 'merge', operator: 'eve', models: [] }],
  ];
}

/** An entry with its times replaced (each side stamps its own clock). */
function untimed(v: unknown): unknown {
  return JSON.parse(JSON.stringify(v ?? null), (k, x) => (typeof k === 'string' && (k === 'at' || k.endsWith('_at')) && typeof x === 'string' ? 'T' : x));
}

test('pending-step-overrides.json: Go records every kind of change → TS reads it and rewrites it byte for byte', { timeout: 120_000 }, async () => {
  const dir = tmp();
  const sealed = sealedScene();
  const ans = goRun({ op: 'override', data_dir: dir, changes: changes(sealed).map(([wi, ch]) => wire(wi, ch)) });
  for (const o of ans['outcomes']) assert.equal(o['err'], '');
  const goBytes = readFileSync(join(dir, 'pending-step-overrides.json'), 'utf8');
  const r = core(dir);
  const m = await readPendingOverrides(r);
  assert.deepEqual([...m.keys()].sort(), ['wi_a', 'wi_b']);
  const r2 = core(tmp());
  await writePendingOverrides(r2, m);
  assert.equal(readFileSync(join(r2.cfg.dataDir!, 'pending-step-overrides.json'), 'utf8'), goBytes);
  // TS's read face answers what Go's answered after its last change of each work item
  for (const wi of ['wi_a', 'wi_b']) {
    const goLast = [...ans['outcomes']].filter((_, i) => changes(sealed)[i]![0] === wi).at(-1)!['pending'];
    assert.deepEqual(JSON.parse(marshal(pendingOverridesFile, new Map([[wi, await pendingStepOverrides(r, wi)]])))[wi], goLast);
  }
});

test('pending overlay: TS and Go answer every change alike, and Go reads the record TS writes', { timeout: 120_000 }, async () => {
  const sealed = sealedScene();
  const seq = changes(sealed);
  const ans = goRun({ op: 'override', data_dir: tmp(), changes: seq.map(([wi, ch]) => wire(wi, ch)) });
  const r = core(tmp());
  for (let i = 0; i < seq.length; i++) {
    const [wi, ch] = seq[i]!;
    const out = await applyStepOverrideTurn(r, wi, ch, null, noPush, tsNow);
    const go = ans['outcomes'][i];
    assert.deepEqual(
      { posture: out.posture, changed: out.changed, published: out.published, note: out.note, entry: untimed(out.entry && JSON.parse(marshal(StepOverride, out.entry))) },
      { posture: go['posture'], changed: go['changed'], published: go['published'], note: go['note'], entry: untimed(go['entry']) },
      `change ${i}`,
    );
    assert.deepEqual(untimed(JSON.parse(marshal(pendingOverridesFile, new Map([[wi, await pendingStepOverrides(r, wi)]])))[wi]), untimed(go['pending']), `pending after change ${i}`);
  }
  // Go reads the TS-written record: the same entries, times included
  const back = goRun({ op: 'restart', data_dir: r.cfg.dataDir, pending_for: ['wi_a', 'wi_b', 'wi_none'] });
  const mine = await readPendingOverrides(r);
  assert.deepEqual(back['pending'], {
    wi_a: JSON.parse(marshal(pendingOverridesFile, mine))['wi_a'],
    wi_b: JSON.parse(marshal(pendingOverridesFile, mine))['wi_b'],
    wi_none: null,
  });
});

test('pending overlay: a torn record refuses the write on both sides and stays as it was', { timeout: 120_000 }, async () => {
  for (const text of ['{"wi_a":', 'null', '[]']) {
    const goDir = tmp();
    writeFileSync(join(goDir, 'pending-step-overrides.json'), text);
    const ans = goRun({ op: 'override', data_dir: goDir, changes: [wire('wi_a', { step: 'build', operator: 'o', tier: 't' })] });
    const tsDir = tmp();
    writeFileSync(join(tsDir, 'pending-step-overrides.json'), text);
    const prefix = 'the pending step-override record does not parse (not overwriting it; fix or remove the file, then retry): ';
    assert.ok(String(ans['outcomes'][0]['err']).startsWith(prefix), ans['outcomes'][0]['err']);
    await assert.rejects(applyStepOverrideTurn(core(tsDir), 'wi_a', { step: 'build', operator: 'o', tier: 't' }, null, noPush), (e: Error) => e.message.startsWith(prefix));
    if (text === 'null') {
      assert.equal(ans['outcomes'][0]['err'], prefix + 'the record is not a JSON object');
    }
    for (const d of [goDir, tsDir]) assert.equal(readFileSync(join(d, 'pending-step-overrides.json'), 'utf8'), text);
  }
});

const T0 = '2026-11-15T01:37:30Z';
const T1 = '2026-11-15T01:37:30.5+00:00';
const T2 = '2026-11-15T02:00:00+01:00'; // earlier than T0 in UTC

/** Overlay/pending pairs for the merge rule: times, tombstones, params, untimed and unparseable times. */
const mergeCases: Array<{ overlay: Record<string, unknown>; pending: Record<string, unknown> }> = [
  { overlay: { steps: {} }, pending: { build: { models: ['pi:a'], models_by: 'p', models_at: T0 } } },
  { overlay: { steps: { build: { models: ['pi:new'], models_by: 'c', models_at: T1 } } }, pending: { build: { models: ['pi:old'], models_by: 'p', models_at: T0 } } },
  { overlay: { steps: { build: { models: ['pi:c'], models_by: 'c', models_at: T0 } } }, pending: { build: { models_cleared: true, models_by: 'p', models_at: T1 } } },
  { overlay: { steps: { build: { models: ['pi:c'], models_by: 'c', models_at: T0 } } }, pending: { build: { models: ['pi:p'], models_by: 'p', models_at: T2 } } },
  { overlay: { steps: { build: { models: ['pi:c'], models_by: 'c', models_at: 'not-a-time' } } }, pending: { build: { models: ['pi:p'], models_by: 'p', models_at: '' } } },
  { overlay: { steps: { build: { models: ['pi:c'], models_by: 'c', models_at: T0 } } }, pending: { build: { models: ['pi:p'], models_by: 'p' } } },
  { overlay: { steps: { build: { models: ['pi:c'], models_at: T0 } } }, pending: { build: { models: [], models_at: T0 } } },
  { overlay: { steps: { build: { tier: 'cap', tier_by: 'c', tier_at: T0 } } }, pending: { build: { tier_cleared: true, tier_by: 'p', tier_at: T1 }, check: { tier: 'x', tier_at: T0 } } },
  { overlay: { steps: { build: { skip: false, skip_by: 'c', skip_at: T1 } } }, pending: { build: { skip: true, skip_by: 'p', skip_at: T0 }, deploy: { skip: true, skip_at: T0 } } },
  {
    overlay: { steps: { build: { params: { a: { value: 'c', by: 'c', at: T1 }, b: { value: 'c', by: 'c', at: T0 } } } } },
    pending: { build: { params: { a: { value: 'p', by: 'p', at: T0 }, b: { by: 'p', at: T1, cleared: true }, c: { value: '', by: 'p', at: T0 }, d: null } }, nil: null },
  },
  { overlay: { steps: { build: null } }, pending: { build: { models: ['pi:x'], models_at: T0, skip: false, skip_at: T0 } } },
];

test('MergedStepOverrides: TS merges every vector as Go does, marking the same aspects', { timeout: 120_000 }, async () => {
  const ans = goRun({ op: 'merge', merges: mergeCases });
  for (let i = 0; i < mergeCases.length; i++) {
    const c = mergeCases[i]!;
    const { ov, applied } = mergedStepOverrides(c.overlay as never, c.pending as never);
    const go = ans['merges'][i];
    assert.deepEqual(JSON.parse(marshal(StepOverrides, ov)), go['merged'], `case ${i}`);
    assert.deepEqual(Object.fromEntries(applied), go['applied'], `case ${i} applied`);
    // the copy leaves the overlay untouched
    assert.deepEqual(c.overlay, mergeCases[i]!.overlay);
  }
});

test('StepParamsOfAttrs: TS keeps and drops exactly what Go does', { timeout: 120_000 }, () => {
  const attrs: Array<Record<string, unknown>> = [
    {},
    { step_params: 'x' },
    { step_params: null },
    { step_params: {} },
    { step_params: { build: { depth: { value: '3', at: T0 }, bare: 'v', nul: { value: null }, num: { value: 3 }, nl: { value: 'a\nb', at: T0 }, noat: { value: 'x' }, badat: { value: 'y', at: 7 }, '': { value: 'z' } }, '': { a: { value: 'b' } }, list: [1], check: { ok: { value: '', at: '' } } } },
    { step_params: { only: { junk: 'x' } }, other: 1 },
  ];
  const ans = goRun({ op: 'params', attrs });
  for (let i = 0; i < attrs.length; i++) {
    const ts = stepParamsOfAttrs(attrs[i]!);
    const asObj = ts === null ? null : Object.fromEntries([...ts].map(([k, v]) => [k, Object.fromEntries(v)]));
    assert.deepEqual(asObj, ans['params'][i], `attrs ${i}`);
  }
});

test('pending overlay: the claim merge of a TS-written pending record over a TS-written overlay equals Go\'s', { timeout: 120_000 }, async () => {
  const cap = tmp();
  await writeStepOverrides(cap, { steps: { build: { models: ['pi:cap'], models_by: 'c', models_at: T1 } } });
  const ov = JSON.parse(readFileSync(join(cap, 'runtime-state', 'step-overrides.json'), 'utf8'));
  const pending = { build: { models: ['pi:pend'], models_by: 'p', models_at: T0, skip: true, skip_by: 'p', skip_at: T0 } };
  const ans = goRun({ op: 'merge', merges: [{ overlay: ov, pending }] });
  const { ov: merged } = mergedStepOverrides(ov, pending as never);
  assert.deepEqual(JSON.parse(marshal(StepOverrides, merged)), ans['merges'][0]['merged']);
});
