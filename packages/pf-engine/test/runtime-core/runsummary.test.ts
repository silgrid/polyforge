// The run summary reads the capsule's own records: the stamped hand-off sections (either header language), the
// execution record (skipped steps, infrastructure failures, rewinds), the review record of its round, the lane
// snapshot's rewind budget and the materialization marker's lane identity; the built document is the conformance
// table conformance/tables/run-summary.built.json, which the Go contract tests validate against the schema. The
// seal writes it before every end that leaves the capsule: a done one in wrapping after the wrap's marks, a parked
// or failed one before its end; a failing write never holds the close.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { api } from '@polyforge/pf-core/contract';
import { FinishBlocked, FinishWrapped, start, stop } from '@polyforge/pf-engine/runtime/core';
import { buildRunSummary, ReasonPrefixes, reasonKind, stampedSections } from '../../src/runtime/core/runsummary.ts';
import { renderSection, type Header } from '../../src/stepcall/handoff.ts';
import { FakeHub, newTestRuntime } from './helpers.ts';

const T = { timeout: 20_000 };
const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const builtGolden = join(repo, 'conformance', 'tables', 'run-summary.built.json');

const usage = (input: number, output: number) => ({ known: true, includesSubagents: false, input, cacheRead: input * 10, cacheWrite: input * 2, output, contextPeak: 1 });

function section(h: Header): string {
  return renderSection({ call: 1, events: null, ownerMessages: null, perOwner: null, repos: null, evidence: null, ...h }, 'body');
}

async function fixture(dir: string): Promise<void> {
  const put = async (rel: string, v: unknown) => {
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await writeFile(join(dir, rel), typeof v === 'string' ? v : JSON.stringify(v));
  };
  await put('capsule.json', { work_item_id: 'wi_rs1', capsule_id: 'cap_rs1', project: 'demo', bundle_name: 'demo', repos: {}, created_at: '2026-12-07T08:00:00Z' });
  await put('runtime-state/work-item.json', { id: 'wi_rs1', slug: 'demo#7', project: 'demo', goal: 'g', content: null, labels: null, priority: 'normal', milestone: null, bundle_name: 'demo', updated_at: 't' });
  await put('sync/materialized.json', { bundle_name: 'demo', contract: 1, source: 'builtin', content_hash: 'sha256:0123abcd', targets: [], completed_at: '2026-12-07T08:00:30Z' });
  await put('workflows/demo/workflow.yaml', 'contract: 1\nname: demo\ndescription: A test lane.\nmax_rewinds: 2\nsteps:\n  - id: build\n  - id: review\n    gate: true\n    on_fail: { target: build }\n  - id: verification\n  - id: merge\n    skippable: true\n');
  await put('runtime-state/execution.json', {
    capsule_id: 'cap_rs1', work_item_id: 'wi_rs1', current_step: 'verification', workflow_status: 'blocked',
    blocked_reason: "the lane's rewind budget is spent: review failed 3 times",
    steps: {
      build: { status: 'done', attempts: [{ cause: 'infra_failure', attempt_seq: 1, started_at: '2026-12-07T08:01:00Z', failure_cause: 'rate_limited', candidate: 'pi:glm' }] },
      review: { status: 'done', attempts: [] },
      verification: { status: 'in_progress', attempts: [] },
      merge: { status: 'skipped' },
    },
    rewind_stats: { count: 1, rewinds: [{ gate: 'review', to_step: 'build', class: 'charged', at: '2026-12-07T08:30:00Z', reason: 'review round 1 handed off fail' }, { gate: 'x', to_step: 'y', class: 'bogus', at: 't', reason: '' }] },
  });
  await put('artifacts/review.json', {
    schema: 'pf-review/1', round: 2, verdict: 'merge',
    findings: [{ id: 1, severity: 'non-blocking', class: 'bug' }],
    acceptance: [{ ac_id: 'AC1', result: 'pass' }, { ac_id: 'AC2', result: 'pass' }],
  });
  const doc =
    '# 交接文档\n' +
    section({ step: 'build', round: 1, spawn: 1, startedAt: '2026-12-07T08:02:00Z', endedAt: '2026-12-07T08:20:00Z', duration: '18m0s', model: 'pi:glm', status: 'done', language: 'zh-CN', usage: usage(100, 50) }) +
    section({ step: 'review', round: 1, spawn: 1, startedAt: '2026-12-07T08:21:00Z', endedAt: '2026-12-07T08:29:30.5Z', duration: '8m30.5s', model: 'claude:opus', status: 'fail', language: 'en', usage: { ...usage(0, 0), known: false } }) +
    '\n---\n\n## 事件 · 回退\n\n- 触发：x\n' +
    section({ step: 'build', round: 2, spawn: 2, startedAt: '2026-12-07T08:31:00Z', endedAt: '2026-12-07T08:40:00Z', duration: '9m0s', model: 'pi:glm', status: 'done', language: 'en', usage: usage(40, 20) }) +
    section({ step: 'review', round: 2, spawn: 2, startedAt: '2026-12-07T08:41:00Z', endedAt: '2026-12-07T08:45:00Z', duration: '4m0s', model: 'claude:opus', status: 'done', language: 'zh-CN', usage: usage(30, 10) }) +
    section({ step: 'verification', round: 1, spawn: 1, startedAt: '2026-12-07T08:46:00Z', endedAt: '—', duration: '', model: 'pi:glm', status: 'fail', language: 'en', usage: usage(5, 5) }) +
    section({ step: 'verification', round: 1, spawn: 2, startedAt: 't', endedAt: 't', duration: '1s', model: 'pi:glm', status: 'rewind', to: 'build', language: 'en', usage: usage(1, 1) });
  await put('artifacts/handoff.md', doc);
}

test('buildRunSummary: the capsule records as one pf-run-summary/1 document (the conformance table)', T, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rs-'));
  try {
    await fixture(dir);
    const s = await buildRunSummary({
      capsuleDir: dir, bundle: 'demo', outcome: 'parked', reason: '', machine: 'm-rs', laneVersion: 9,
      notes: { total: 2, by_kind: { decision: 1, notice: 1 }, by_state: { pending: 1, follow_up: 1 } },
      endedAt: '2026-12-07T09:00:00Z', writtenAt: '2026-12-07T09:00:00Z',
    });
    const text = JSON.stringify(s, null, 2) + '\n';
    if (process.env['PF_RECORD_GOLDEN'] === '1') await writeFile(builtGolden, text);
    assert.equal(text, await readFile(builtGolden, 'utf8'), 'the built summary differs from conformance/tables/run-summary.built.json (PF_RECORD_GOLDEN=1 rewrites it)');
    assert.equal(s.lane.version, null, 'a built-in lane carries no registry version');
    assert.deepEqual(s.steps.map((x) => `${x.step}/${x.round}/${x.status}`), ['build/1/done', 'review/1/fail', 'build/2/done', 'review/2/done', 'verification/1/fail', 'merge/0/skipped']);
    assert.equal(s.steps[1]!.duration_s, 510);
    assert.equal(s.steps[4]!.ended_at, null);
    assert.deepEqual(s.review.rounds.map((r) => [r.round, r.verdict, r.blocking]), [[1, 'redo', null], [2, 'merge', 0]]);
    assert.equal(s.review.first_pass, false);
    assert.equal(s.outcome.reason_kind, 'rework_exhausted');
    assert.deepEqual([s.usage.known_dispatches, s.usage.unknown_dispatches, s.usage.total.input], [5, 1, 176], 'the rewind section counts');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('buildRunSummary: rewind, cancel and waive sections go to events, each kind its own list, their usage in the totals', T, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rs-ev-'));
  try {
    await fixture(dir);
    const extra =
      section({ step: 'verification', round: 2, spawn: 3, startedAt: '2026-12-07T08:50:00Z', endedAt: '2026-12-07T08:51:00Z', duration: '1m0s', model: 'pi:glm', status: 'waive', language: 'zh-CN', usage: usage(7, 3) }) +
      section({ step: 'merge', round: 1, spawn: 1, startedAt: '2026-12-07T08:52:00Z', endedAt: '2026-12-07T08:52:30Z', duration: '30s', model: 'claude:opus', status: 'cancel', language: 'en', usage: { ...usage(0, 0), known: false } });
    await writeFile(join(dir, 'artifacts/handoff.md'), (await readFile(join(dir, 'artifacts/handoff.md'), 'utf8')) + extra);
    const s = await buildRunSummary({
      capsuleDir: dir, bundle: 'demo', outcome: 'parked', reason: '', machine: 'm-rs', laneVersion: null, notes: null,
      endedAt: '2026-12-07T09:00:00Z', writtenAt: '2026-12-07T09:00:00Z',
    });
    assert.deepEqual(s.events.rewind.map((x) => `${x.step}/${x.round}/${x.dispatch}`), ['verification/1/2']);
    assert.deepEqual(s.events.waive, [{ step: 'verification', round: 2, dispatch: 3, started_at: '2026-12-07T08:50:00Z', ended_at: '2026-12-07T08:51:00Z', duration_s: 60, model: 'pi:glm', usage: { input: 7, cache_read: 70, cache_write: 14, output: 3 } }]);
    assert.deepEqual(s.events.cancel.map((x) => [x.step, x.usage]), [['merge', null]]);
    assert.ok(s.steps.every((x) => !['rewind', 'cancel', 'waive'].includes(x.status)), 'steps keep the schema enum');
    // the four step sections with usage, the rewind and the waive; the step section and the cancel without
    assert.deepEqual([s.usage.known_dispatches, s.usage.unknown_dispatches, s.usage.total.input], [6, 2, 183]);
    assert.equal(s.usage.by_step['verification']!.input, 5 + 1 + 7);
    assert.equal(s.usage.by_model['pi:glm']!.input, 100 + 40 + 5 + 1 + 7);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('stampedSections: event sections and bodies are not stamped headers; a pipe in a value is unescaped', T, () => {
  const doc = section({ step: 'build', round: 1, spawn: 1, status: 'done', model: 'a|b', language: 'en' }) + '\n---\n\n## Event · Rewind\n\n| Step | not a header |\n';
  const got = stampedSections(doc);
  assert.equal(got.length, 1);
  assert.equal(got[0]!.model, 'a|b');
});

test('reasonKind reads the schema prefix table; the code table is the schema one', T, async () => {
  const schema = JSON.parse(await readFile(join(repo, 'conformance', 'tables', 'run-summary.schema.json'), 'utf8')) as { 'x-reason-prefixes': { prefix: string; kind: string }[] };
  assert.deepEqual(ReasonPrefixes, schema['x-reason-prefixes']);
  assert.equal(reasonKind('done', 'no usable model: x'), '');
  assert.equal(reasonKind('parked', 'no usable model: x'), 'model_unavailable');
  assert.equal(reasonKind('failed', 'boom'), 'other');
});

function note(id: string, kind: string, state = 'open'): api.RunNote {
  return { id, work_item_id: 'wi', slug: 'p#1', kind, title: id, body: '', evidence: '', step: 'build', round: 1, spawn: 1, machine_id: 'm', noted_at: 't', created_at: 't', state };
}

test('the seal writes the run summary in wrapping after the marks (done), before the end (parked)', T, async () => {
  const hub = new FakeHub();
  const rig = await newTestRuntime({}, hub);
  try {
    const wi = 'wi_rs_done';
    hub.notes.set(wi, [note('a', 'decision')]);
    await start(rig.r, null, wi, {});
    await stop(rig.r, null, wi, FinishWrapped);
    const done = hub.summaries.get(wi) ?? [];
    assert.equal(done.length, 1);
    assert.equal(done[0]!['outcome'].status, 'done');
    assert.deepEqual(done[0]!['notes'], { total: 1, by_kind: { decision: 1 }, by_state: { handled: 1 } }, 'counted after the wrap marked the note');
    const at = hub.summaryLogAt[0]!;
    const ends = (from: number, to: number) => hub.log.slice(from, to).filter((l) => l.startsWith('mark ') || l.startsWith('end '));
    assert.deepEqual(ends(0, at), [`end ${wi} wrapping`, `mark ${wi} a handled`]);
    assert.deepEqual(ends(at, hub.log.length), [`end ${wi} done`]);

    const wi2 = 'wi_rs_park';
    await start(rig.r, null, wi2, {});
    await stop(rig.r, null, wi2, FinishBlocked);
    const parked = hub.summaries.get(wi2) ?? [];
    assert.equal(parked.length, 1);
    assert.equal(parked[0]!['outcome'].status, 'parked');
    assert.deepEqual(ends(hub.summaryLogAt[1]!, hub.log.length), [`end ${wi2} parked`]);
  } finally {
    await rig.cleanup();
  }
});

test('a failing summary write never holds the close', T, async () => {
  const hub = new FakeHub();
  hub.writeRunSummary = async () => {
    throw new Error('aihub down');
  };
  const rig = await newTestRuntime({}, hub);
  try {
    const wi = 'wi_rs_fail';
    await start(rig.r, null, wi, {});
    await stop(rig.r, null, wi, FinishWrapped);
    assert.ok(hub.log.includes(`end ${wi} done`));
  } finally {
    await rig.cleanup();
  }
});
