// A lane's run summaries in, its statistics, numbered findings, sampled cases and checked suggestions out. Every
// expected value below is counted by hand from the summaries the test builds, not read back from the module.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  checkSuggestions, laneFindings, laneStats, laneVerdict, latestPerCapsule, nearestRank, RunSummarySchema, sampleCases, versionRows,
  type RunSummary,
} from '../src/workflow/laneanalysis.ts';

type Step = RunSummary['steps'][number];
type Round = RunSummary['review']['rounds'][number];

const usage = (output: number) => ({ input: 1, cache_read: 10, cache_write: 2, output });
const step = (name: string, round: number, status: Step['status'], duration: number | null, out: number | null = 100): Step => ({
  step: name, round, dispatch: round, status, started_at: null, ended_at: null, duration_s: duration, model: 'm', usage: out === null ? null : usage(out),
});
const round = (n: number, verdict: Round['verdict'], classes: Round['classes'] = {}): Round => ({
  round: n, verdict, blocking: Object.values(classes).reduce((a, b) => a + (b ?? 0), 0), non_blocking: 0, classes, acceptance: {},
});

/** One summary; `n` names the ticket demo#n, `ended` is the hour of 2026-12-20 its session ended. */
function summary(n: number, o: {
  version?: number | null; source?: RunSummary['lane']['source']; hash?: string; capsule?: string; ended?: number;
  status?: RunSummary['outcome']['status']; reason?: string; kind?: RunSummary['outcome']['reason_kind'];
  steps?: Step[]; rewinds?: number; rounds?: Round[]; firstRed?: boolean | null; infra?: number; claimed?: number;
} = {}): RunSummary {
  const ended = o.ended ?? n;
  const at = (h: number) => `2026-12-20T${String(h).padStart(2, '0')}:00:00Z`;
  const rounds = o.rounds ?? [round(1, 'merge')];
  const steps = o.steps ?? [step('build', 1, 'done', 600), step('review', 1, 'done', 60)];
  const known = steps.filter(s => s.status !== 'skipped' && s.usage !== null);
  return {
    schema: RunSummarySchema,
    written_at: at(ended),
    work_item: { id: `wi_t${n}`, slug: `demo#${n}`, project: 'demo' },
    lane: { source: o.source ?? 'public', name: 'develop', version: o.version === undefined ? 1 : o.version, hash: o.hash ?? 'sha256:aa', max_rewinds: 2 },
    capsule: { id: o.capsule ?? `cap_${n}`, machine: 'm-a', first_claim_at: at(0), session_claimed_at: at(o.claimed ?? 0), session_ended_at: at(ended) },
    outcome: { status: o.status ?? 'done', reason: o.reason ?? '', reason_kind: o.kind ?? '' },
    steps,
    infra_failures: Array.from({ length: o.infra ?? 0 }, () => ({ step: 'build', at: null, failure_cause: 'rate_limited', candidate: 'm/pi' })),
    rewinds: Array.from({ length: o.rewinds ?? 0 }, () => ({ gate: 'review', to_step: 'build', class: 'charged' as const, at: null, reason: 'review handed off fail' })),
    review: { rounds, first_pass: rounds.length ? rounds[0]!.verdict === 'merge' : null, fixup: { runs: 0, done: 0 } },
    verification: { rounds: [], first_red: o.firstRed ?? null },
    notes: null,
    usage: { known_dispatches: known.length, unknown_dispatches: steps.length - known.length, total: usage(0), by_step: {}, by_model: {} },
  };
}

/**
 * Five tickets on v1: t1 passes first time; t2 is reworked once (bug); t3 twice (bug 2, ac_gap 1); t4 spends its rework
 * budget (parked), is resumed on the same capsule and finishes; t5 has no review and fails on a model outage after two
 * rate limits.
 */
function lane(): RunSummary[] {
  return [
    summary(1, { steps: [step('build', 1, 'done', 100), step('review', 1, 'done', 50)] }),
    summary(2, { rewinds: 1, rounds: [round(1, 'redo', { bug: 1 }), round(2, 'merge')],
      steps: [step('build', 1, 'done', 300), step('review', 1, 'fail', 50), step('build', 2, 'done', 200), step('review', 2, 'done', 50)] }),
    summary(3, { rewinds: 2, rounds: [round(1, 'redo', { bug: 1, ac_gap: 1 }), round(2, 'redo', { bug: 1 }), round(3, 'merge')],
      steps: [step('build', 1, 'done', 400), step('review', 1, 'fail', 50), step('review', 2, 'fail', 50), step('review', 3, 'done', 50)] }),
    summary(4, { ended: 6, status: 'parked', kind: 'rework_exhausted', reason: "the lane's rewind budget is spent: 2 of 2", rewinds: 2,
      rounds: [round(1, 'redo', { bug: 1 }), round(2, 'redo')], steps: [step('review', 1, 'fail', null), step('review', 2, 'fail', null)] }),
    summary(4, { ended: 9, claimed: 7, rewinds: 2, rounds: [round(1, 'redo', { bug: 1 }), round(2, 'redo'), round(3, 'merge')],
      steps: [step('review', 1, 'fail', null), step('review', 2, 'fail', null), step('review', 3, 'done', null)] }),
    summary(5, { status: 'failed', kind: 'model_unavailable', reason: 'no usable model: every candidate refused', rounds: [], infra: 2,
      steps: [step('build', 1, 'blocked', 30, null)] }),
  ];
}

test('the latest summary of a capsule carries its counts; every session end keeps its outcome', { timeout: 10_000 }, () => {
  const { latest, outcomes, skipped } = latestPerCapsule(lane());
  assert.equal(latest.length, 5);
  assert.equal(skipped, 0);
  const t4 = latest.find(s => s.work_item.id === 'wi_t4')!;
  assert.equal(t4.outcome.status, 'done');
  assert.equal(t4.review.rounds.length, 3);
  assert.deepEqual(outcomes.filter(o => o.work_item === 'wi_t4').map(o => o.status), ['parked', 'done']);
});

test('the same session end written twice counts once, and another schema is set aside, not read', { timeout: 10_000 }, () => {
  const again = { ...summary(4, { ended: 6, status: 'parked', kind: 'rework_exhausted' }), written_at: '2026-12-20T06:30:00Z' };
  const alien = { ...summary(8), schema: 'pf-run-summary/2' } as unknown as RunSummary;
  const { latest, outcomes, skipped } = latestPerCapsule([...lane(), again, alien]);
  assert.equal(skipped, 1);
  assert.equal(latest.length, 5);
  assert.deepEqual(outcomes.filter(o => o.work_item === 'wi_t4').map(o => o.status), ['parked', 'done']);
});

test('the statistics of a lane, counted per ticket', { timeout: 10_000 }, () => {
  const stats = laneStats(lane());
  const all = stats.overall;
  assert.equal(stats.tickets, 5);
  assert.equal(all.tickets, 5);
  assert.deepEqual(all.final, { done: 4, parked: 0, failed: 1 });
  assert.deepEqual(all.parked, { tickets: 1, by_kind: [{ kind: 'rework_exhausted', count: 1, tickets: ['demo#4'] }] });
  assert.deepEqual(all.failed, { tickets: 1, by_kind: [{ kind: 'model_unavailable', count: 1, tickets: ['demo#5'] }] });
  assert.deepEqual(all.first_pass, { yes: 1, no: 3, unknown: 1, rate: 0.25, failed_tickets: ['demo#2', 'demo#3', 'demo#4'] });
  assert.deepEqual(all.rework, { '0': 2, '1': 1, '2': 2, '3+': 0, exhausted: 1 });
  assert.deepEqual(all.rewinds, [{ gate: 'review', to_step: 'build', count: 5, tickets: ['demo#2', 'demo#3', 'demo#4'] }]);
  assert.deepEqual(all.review_classes, [
    { class: 'bug', count: 4, tickets: ['demo#2', 'demo#3', 'demo#4'] },
    { class: 'ac_gap', count: 1, tickets: ['demo#3'] },
  ]);
  // review fails are the rewinds above; only t5's blocked build is a step failure of its own
  assert.deepEqual(all.step_failures, [{ step: 'build', count: 1, tickets: ['demo#5'] }]);
  assert.deepEqual(all.infra, [{ cause: 'rate_limited', count: 2, tickets: ['demo#5'] }]);
  // build: 100, 300, 200, 400, 30 → sorted 30 100 200 300 400; median rank 3 = 200, p90 rank 5 = 400
  assert.deepEqual(all.durations.find(d => d.step === 'build'), { step: 'build', n: 5, median_s: 200, p90_s: 400 });
  assert.equal(all.tokens.tickets_known, 4);
  assert.deepEqual(stats.versions, ['v1']);
});

test('nearest-rank percentiles', { timeout: 10_000 }, () => {
  assert.equal(nearestRank([], 0.5), null);
  assert.equal(nearestRank([7], 0.9), 7);
  assert.equal(nearestRank([100, 200, 300, 400], 0.5), 200);
  assert.equal(nearestRank([100, 200, 300, 400], 0.9), 400);
});

test('versions are counted apart so a change can be compared before and after', { timeout: 10_000 }, () => {
  const rows = [...lane(), summary(6, { version: 2 }), summary(7, { version: 2 }),
    summary(8, { source: 'builtin', version: null, hash: '' }), summary(9, { source: 'workspace', version: null, hash: 'sha256:0123456789abcdef' })];
  const stats = laneStats(rows);
  assert.deepEqual(stats.versions, ['v1', 'v2', 'builtin', 'workspace:0123456789ab']);
  assert.deepEqual(stats.by_version.v2!.first_pass, { yes: 2, no: 0, unknown: 0, rate: 1, failed_tickets: [] });
  assert.equal(stats.by_version.v1!.first_pass.rate, 0.25);
  assert.equal(stats.overall.tickets, 9);
});

test('findings carry their evidence and are numbered in a fixed order', { timeout: 10_000 }, () => {
  const findings = laneFindings(laneStats(lane()).overall);
  assert.deepEqual(findings.map(f => [f.id, f.kind, f.key, f.count, f.tickets]), [
    ['F1', 'parked', 'rework_exhausted', 1, ['demo#4']],
    ['F2', 'failed', 'model_unavailable', 1, ['demo#5']],
    ['F3', 'first_pass', 'review', 3, ['demo#2', 'demo#3', 'demo#4']],
    ['F4', 'rewind', 'review→build', 5, ['demo#2', 'demo#3', 'demo#4']],
    ['F5', 'review_class', 'bug', 4, ['demo#2', 'demo#3', 'demo#4']],
  ]);
  // one ticket is not a pattern for the repeatable kinds: ac_gap (t3 only), rate limits and t5's blocked build (t5 only)
  assert.ok(findings.every(f => f.text.length > 0 && f.text.includes(String(f.count))));
});

test('the verdict before any model is asked', { timeout: 10_000 }, () => {
  assert.deepEqual(laneVerdict(laneStats([summary(1), summary(2)]).overall, []), { kind: 'insufficient', tickets: 2 });
  const clean = laneStats([summary(1), summary(2), summary(3)]).overall;
  assert.deepEqual(laneFindings(clean), []);
  assert.deepEqual(laneVerdict(clean, laneFindings(clean)), { kind: 'none' });
  const stats = laneStats(lane()).overall;
  assert.deepEqual(laneVerdict(stats, laneFindings(stats)), { kind: 'ask' });
});

test('sampled cases take one ticket per finding in turn, newest first, at most the limit', { timeout: 10_000 }, () => {
  const rows = lane();
  const findings = laneFindings(laneStats(rows).overall);
  const cases = sampleCases(rows, findings, 3);
  // F1 → demo#4; F2 → demo#5; F3 → the newest of demo#2, demo#3 not yet taken (demo#3 ended at 03:00)
  assert.deepEqual(cases.map(c => c.ticket), ['demo#4', 'demo#5', 'demo#3']);
  const t4 = cases[0]!;
  assert.deepEqual(t4.outcomes.map(o => o.status), ['parked', 'done']);
  assert.equal(t4.outcomes[0]!.reason, "the lane's rewind budget is spent: 2 of 2");
  assert.deepEqual(t4.review.map(r => r.verdict), ['redo', 'redo', 'merge']);
  assert.equal(t4.rewinds.length, 2);
  // only the tickets a finding names are cases: demo#1 passed and is never sampled
  assert.deepEqual(sampleCases(rows, findings, 8).map(c => c.ticket), ['demo#4', 'demo#5', 'demo#3', 'demo#2']);
  assert.deepEqual(sampleCases(rows, [], 8), []);
});

test('a suggestion stands only on a finding; its evidence is the finding\'s, never the model\'s', { timeout: 10_000 }, () => {
  const findings = laneFindings(laneStats(lane()).overall);
  const answer = 'Here is my analysis.\n```json\n' + JSON.stringify({ suggestions: [
    { finding: 'F4', problem: 'review sends work back to build', change: 'add a self-check list to build', metric: 'rework_rounds',
      expected: 'fewer rework rounds', tickets: ['demo#99'], count: 40 },
    { finding: 'F9', problem: 'invented', change: 'x', metric: 'first_pass_rate' },
    { finding: 'F3', problem: 'no change given', metric: 'first_pass_rate' },
    { finding: 'F5', problem: 'p', change: 'c', metric: 'happiness' },
  ] }) + '\n```\n';
  const checked = checkSuggestions(answer, findings);
  assert.equal(checked.ok, true);
  if (!checked.ok) return;
  assert.equal(checked.dropped, 3);
  assert.equal(checked.suggestions.length, 1);
  const s = checked.suggestions[0]!;
  assert.equal(s.finding, 'F4');
  assert.deepEqual(s.evidence, { kind: 'rewind', key: 'review→build', count: 5, tickets: ['demo#2', 'demo#3', 'demo#4'] });
  assert.equal(s.metric, 'rework_rounds');
});

test('an answer that says nothing usable is a failure, an empty list is no suggestion', { timeout: 10_000 }, () => {
  const findings = laneFindings(laneStats(lane()).overall);
  assert.equal(checkSuggestions('I could not decide.', findings).ok, false);
  assert.equal(checkSuggestions('```json\n{"suggestions": 3}\n```', findings).ok, false);
  const empty = checkSuggestions('{"suggestions": []}', findings);
  assert.deepEqual(empty, { ok: true, suggestions: [], dropped: 0 });
  const long = checkSuggestions(JSON.stringify({ suggestions: Array.from({ length: 12 }, () => (
    { finding: 'F1', problem: 'p'.repeat(800), change: 'c', metric: 'park_rate' })) }), findings);
  assert.equal(long.ok, true);
  if (!long.ok) return;
  assert.equal(long.suggestions.length, 10);
  assert.equal(long.suggestions[0]!.problem.length, 500);
});

const tables = resolve(import.meta.dirname, '..', '..', '..', 'conformance', 'tables');
const schema = JSON.parse(readFileSync(join(tables, 'run-summary.schema.json'), 'utf8'));

test('the shipped example reads as one ticket counted by hand', { timeout: 10_000 }, () => {
  const example = JSON.parse(readFileSync(join(tables, 'run-summary.example.json'), 'utf8')) as RunSummary;
  const stats = laneStats([example]);
  const all = stats.overall;
  assert.equal(stats.skipped, 0);
  assert.deepEqual(stats.versions, ['installed:5f0c1e2d']);
  assert.deepEqual(all.final, { done: 1, parked: 0, failed: 0 });
  assert.deepEqual(all.first_pass, { yes: 0, no: 1, unknown: 0, rate: 0, failed_tickets: ['demo#12'] });
  assert.deepEqual(all.rework, { '0': 0, '1': 1, '2': 0, '3+': 0, exhausted: 0 });
  assert.deepEqual(all.rewinds, [{ gate: 'review', to_step: 'build', count: 1, tickets: ['demo#12'] }]);
  assert.deepEqual(all.review_classes.map(c => [c.class, c.count]), [['ac_gap', 1], ['bug', 1], ['regression', 1]]);
  // review's one fail is the rewind it caused; the fixup verdict is not a failure
  assert.deepEqual(all.step_failures, []);
  assert.deepEqual(all.infra, [{ cause: 'rate_limited', count: 1, tickets: ['demo#12'] }]);
  assert.deepEqual(all.tokens.total, { input: 251, cache_read: 5790000, cache_write: 370000, output: 65300 });
  assert.deepEqual(all.durations.find(d => d.step === 'build'), { step: 'build', n: 2, median_s: 960, p90_s: 2790 });
  // one ticket: too few to say anything about the lane
  assert.deepEqual(laneVerdict(all, laneFindings(all)), { kind: 'insufficient', tickets: 1 });
});

test('the fields and values this module reads are the schema\'s', { timeout: 10_000 }, () => {
  const example = JSON.parse(readFileSync(join(tables, 'run-summary.example.json'), 'utf8')) as Record<string, unknown>;
  const read: (keyof RunSummary)[] = ['schema', 'written_at', 'work_item', 'lane', 'capsule', 'outcome', 'steps', 'infra_failures', 'rewinds',
    'review', 'verification', 'notes', 'events', 'usage'];
  assert.deepEqual([...read].sort(), Object.keys(schema.properties).sort());
  assert.deepEqual(Object.keys(example).sort(), [...read].sort());
  assert.equal(schema.properties.schema.const, RunSummarySchema);
  const p = schema.properties;
  assert.deepEqual(p.outcome.properties.reason_kind.enum, ['', 'rework_exhausted', 'model_unavailable', 'parked', 'other']);
  assert.deepEqual(p.outcome.properties.status.enum, ['done', 'parked', 'failed']);
  assert.deepEqual(p.steps.items.properties.status.enum, ['done', 'fail', 'fixup', 'blocked', 'skipped']);
  assert.deepEqual(p.rewinds.items.properties.class.enum, ['charged', 'owner', 'uncounted', 'landing']);
  assert.deepEqual(p.review.properties.rounds.items.properties.verdict.enum, ['merge', 'fixup', 'redo']);
  assert.deepEqual(Object.keys(p.review.properties.rounds.items.properties.classes.properties), ['bug', 'ac_gap', 'regression', 'ruling', 'project_rule']);
  assert.deepEqual(p.lane.properties.source.enum, ['installed', 'workspace']);
});

test('a version\'s rows are those of the tickets counted under it', { timeout: 10_000 }, () => {
  // demo#6 ran v1, went back to draft and ran again on v2: it counts under v2 only, with both capsules' rows
  const rows = [summary(1), summary(6, { capsule: 'cap_6a' }), summary(6, { capsule: 'cap_6b', version: 2, ended: 8 }), summary(7, { version: 2 })];
  rows[2]!.capsule.first_claim_at = '2026-12-20T07:00:00Z';
  assert.deepEqual(versionRows(rows, 'v2').map(s => s.capsule.id), ['cap_6a', 'cap_6b', 'cap_7']);
  assert.deepEqual(versionRows(rows, 'v1').map(s => s.capsule.id), ['cap_1']);
  assert.deepEqual(laneStats(rows).by_version.v2!.tickets, 2);
  assert.deepEqual(versionRows(rows, 'v9'), []);
});

test('a parked or failed finding names its reason in words a person reads; its key stays the schema\'s kind', { timeout: 10_000 }, () => {
  const findings = laneFindings(laneStats(lane()).overall);
  assert.deepEqual(findings.slice(0, 2).map(f => [f.key, f.text]), [
    ['rework_exhausted', '1 张票搁置，原因：返工次数用完'],
    ['model_unavailable', '1 张票失败，原因：没有可用的模型'],
  ]);
  const other = summary(9, { status: 'parked', kind: 'other', reason: 'the step asked a question' });
  const unknown = laneFindings(laneStats([summary(1), summary(2), other]).overall);
  assert.deepEqual(unknown.map(f => [f.key, f.text]), [['other', '1 张票搁置，原因：其他']]);
  const waits = summary(9, { status: 'parked', kind: 'parked', reason: 'parked:question: A or B?' });
  assert.deepEqual(laneFindings(laneStats([summary(1), summary(2), waits]).overall).map(f => [f.key, f.text]),
    [['parked', '1 张票搁置，原因：停下等人处理']]);
});
