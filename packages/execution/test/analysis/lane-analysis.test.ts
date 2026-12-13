// lane-analysis.test.ts — POST /lane-analysis and its two reads over the fake AIHub's run summaries and the task
// manager: no task without a finding, the model's answer checked against the counted findings, an AIHub without the
// route refused, and the routes closed to step and task tokens.

import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { T, World, waitFor } from './fixtures.ts';

const at = (h: number) => `2026-12-20T${String(h).padStart(2, '0')}:00:00Z`;
const until = '2026-12-21T00:00:00Z';
const since = '2026-12-01T00:00:00Z';

/** One summary of ticket proj#n; `bad` makes its first review fail with a bug and one charged rewind. */
function summary(n: number, o: { bad?: boolean; version?: number; parked?: boolean; lane?: string } = {}): Record<string, any> {
  const rounds = o.bad ? [{ round: 1, verdict: 'redo', blocking: 1, non_blocking: 0, classes: { bug: 1 }, acceptance: {} },
    { round: 2, verdict: 'merge', blocking: 0, non_blocking: 0, classes: {}, acceptance: {} }]
    : [{ round: 1, verdict: 'merge', blocking: 0, non_blocking: 0, classes: {}, acceptance: {} }];
  const usage = { input: 1, cache_read: 0, cache_write: 0, output: 1 };
  return {
    schema: 'pf-run-summary/1', written_at: at(n),
    work_item: { id: `wi_${n}`, slug: `proj#${n}`, project: 'proj' },
    lane: { source: 'public', name: o.lane ?? 'develop', version: o.version ?? 1, hash: 'sha256:aa', max_rewinds: 2 },
    capsule: { id: `cap_${n}`, machine: 'm_x', first_claim_at: at(0), session_claimed_at: at(0), session_ended_at: at(n) },
    outcome: o.parked ? { status: 'parked', reason: "the lane's rewind budget is spent: 2 of 2", reason_kind: 'rework_exhausted' }
      : { status: 'done', reason: '', reason_kind: '' },
    steps: [{ step: 'build', round: 1, dispatch: 1, status: 'done', started_at: null, ended_at: null, duration_s: 60, model: 'm', usage }],
    infra_failures: [],
    rewinds: o.bad ? [{ gate: 'review', to_step: 'build', class: 'charged', at: null, reason: 'review handed off fail' }] : [],
    review: { rounds, first_pass: !o.bad, fixup: { runs: 0, done: 0 } },
    verification: { rounds: [], first_red: null }, notes: null,
    usage: { known_dispatches: 1, unknown_dispatches: 0, total: usage, by_step: { build: usage }, by_model: { m: usage } },
  };
}

const start = (w: World, body: Record<string, unknown>) =>
  w.req('POST', '/lane-analysis', JSON.stringify({ project: 'proj', lane: 'develop', since, until, ...body }));

test('findings start one task; its answer keeps only the suggestions that name a finding, with the finding\'s evidence', T, async () => {
  const w = await new World().start();
  try {
    w.hub.runSummaries = [summary(1), summary(2, { bad: true }), summary(3, { bad: true }), summary(4, { bad: true, parked: true }),
      summary(5, { lane: 'other', bad: true })];
    w.runner.custom = async () => ({ result: { report: 'thinking…\n```json\n' + JSON.stringify({ suggestions: [
      { finding: 'F3', problem: 'review sends builds back', change: 'add a self-review step before review', metric: 'rework_rounds', expected: 'fewer rewinds',
        tickets: ['proj#99'], count: 50 },
      { finding: 'F17', problem: 'made up', change: 'x', metric: 'tokens' },
    ] }) + '\n```\n', tokens: 7, tokenCapped: false }, err: null });
    const r = await start(w, {});
    assert.equal(r.code, 200, r.body);
    const a = r.json;
    assert.equal(a.verdict, 'ask');
    assert.equal(a.rows, 4, 'the other lane\'s summary is not read');
    assert.equal(w.hub.calls.find(c => c.path.startsWith('/api/v1/run-summaries?'))?.path,
      '/api/v1/run-summaries?lane=develop&since=2026-12-01T00%3A00%3A00Z&until=2026-12-21T00%3A00%3A00Z&limit=200&project=proj');
    // F1 parked (proj#4), F2 first pass (proj#2–4), F3 review→build rewinds, F4 bug
    assert.deepEqual(a.findings.map((f: any) => [f.id, f.kind]), [['F1', 'parked'], ['F2', 'first_pass'], ['F3', 'rewind'], ['F4', 'review_class']]);
    assert.match(a.task_id, /^task_/);
    assert.equal((await w.tasks.show(a.task_id)).spec.title, '车道分析 develop');
    const spec = w.runner.specOf(a.task_id)!;
    assert.ok(spec.prompt.includes('## 数据') && spec.prompt.includes('"F3"') && spec.prompt.includes('proj#4'), 'the prompt carries the findings and cases');
    let done: any;
    await waitFor('the analysis settled', async () => {
      done = (await w.req('GET', '/lane-analysis/' + a.id)).json;
      return done.state !== 'running';
    });
    assert.equal(done.state, 'done', JSON.stringify(done));
    assert.equal(done.dropped, 1);
    assert.equal(done.suggestions.length, 1);
    assert.deepEqual(done.suggestions[0].evidence, { kind: 'rewind', key: 'review→build', count: 3, tickets: ['proj#2', 'proj#3', 'proj#4'] });
    const list = await w.req('GET', `/lane-analysis?project=proj&lane=develop`);
    assert.equal(list.code, 200, list.body);
    assert.deepEqual(list.json.analyses.map((x: any) => [x.id, x.state, x.suggestions]), [[a.id, 'done', 1]]);
  } finally {
    await w.dispose();
  }
});

test('a lane with nothing found is answered without a model; too few tickets say so', T, async () => {
  const w = await new World().start();
  try {
    w.hub.runSummaries = [summary(1), summary(2), summary(3)];
    const clean = await start(w, {});
    assert.equal(clean.code, 200, clean.body);
    assert.deepEqual([clean.json.state, clean.json.verdict, clean.json.task_id, clean.json.findings], ['done', 'none', null, []]);
    w.hub.runSummaries = [summary(1), summary(2, { bad: true, parked: true })];
    const few = await start(w, {});
    assert.deepEqual([few.json.state, few.json.verdict, few.json.task_id], ['done', 'insufficient', null]);
    assert.deepEqual(w.runner.calls, [], 'no model was asked');
  } finally {
    await w.dispose();
  }
});

test('a version is analyzed apart: the troubled v1 does not speak for a clean v2', T, async () => {
  const w = await new World().start();
  try {
    w.hub.runSummaries = [summary(1, { bad: true }), summary(2, { bad: true }), summary(3, { bad: true }),
      summary(4, { version: 2 }), summary(5, { version: 2 }), summary(6, { version: 2 })];
    const v2 = await start(w, { version: 'v2' });
    assert.equal(v2.code, 200, v2.body);
    assert.deepEqual([v2.json.verdict, v2.json.task_id], ['none', null]);
    assert.deepEqual(v2.json.stats.versions, ['v1', 'v2'], 'both versions stay in the statistics for the comparison');
    assert.equal(v2.json.stats.by_version.v1.first_pass.rate, 0);
    assert.equal(v2.json.stats.by_version.v2.first_pass.rate, 1);
    const unknown = await start(w, { version: 'v9' });
    assert.deepEqual([unknown.json.verdict, unknown.json.task_id], ['insufficient', null]);
  } finally {
    await w.dispose();
  }
});

test('a failed task fails the analysis, and an answer without suggestions JSON is a failure, not "no suggestion"', T, async () => {
  const w = await new World().start();
  try {
    w.hub.runSummaries = [summary(1, { bad: true }), summary(2, { bad: true }), summary(3)];
    w.runner.custom = async () => ({ result: { report: 'I could not decide.', tokens: 3, tokenCapped: false }, err: null });
    const a = (await start(w, {})).json;
    let done: any;
    await waitFor('settled', async () => (done = (await w.req('GET', '/lane-analysis/' + a.id)).json).state !== 'running');
    assert.equal(done.state, 'failed');
    assert.match(done.error, /no JSON object/);
    w.runner.custom = async () => ({ result: { report: '', tokens: 0, tokenCapped: false }, err: new Error('the model exploded') });
    const b = (await start(w, {})).json;
    await waitFor('settled', async () => (done = (await w.req('GET', '/lane-analysis/' + b.id)).json).state !== 'running');
    assert.equal(done.state, 'failed');
    assert.match(done.error, /exploded/);
  } finally {
    await w.dispose();
  }
});

test('an AIHub without run summaries is refused, never read as an empty lane', T, async () => {
  const w = await new World().start();
  try {
    w.hub.runSummaries = null;
    const r = await start(w, {});
    assert.equal(r.code, 503, r.body);
    assert.ok(r.body.includes('DAEMON-503') && r.body.includes('predates'), r.body);
    assert.deepEqual(readdirSync(w.dataDir).filter((n) => n === 'lane-analyses'), [], 'nothing recorded');
  } finally {
    await w.dispose();
  }
});

test('bad requests and an unmapped project are refused', T, async () => {
  const w = await new World().start();
  try {
    assert.equal((await start(w, { lane: 'Bad Lane' })).code, 400);
    assert.equal((await start(w, { surprise: 1 })).code, 400);
    assert.equal((await start(w, { since: 'yesterday' })).code, 400);
    assert.equal((await start(w, { project: 'elsewhere' })).code, 412);
    assert.equal((await w.req('GET', '/lane-analysis/la_0000000000000000')).code, 404);
    assert.equal((await w.req('GET', '/lane-analysis?project=proj')).code, 400);
  } finally {
    await w.dispose();
  }
});

test('step and task tokens reach none of the three routes', T, async () => {
  const w = await new World().start();
  try {
    w.hub.runSummaries = [summary(1), summary(2), summary(3)];
    const a = (await start(w, {})).json;
    for (const who of [w.stepIdentity('wi_1'), w.taskIdentity('task_0000000000000001')]) {
      const post = await w.req('POST', '/lane-analysis', JSON.stringify({ project: 'proj', lane: 'develop' }), who);
      const show = await w.req('GET', '/lane-analysis/' + a.id, '', who);
      const list = await w.req('GET', '/lane-analysis?project=proj&lane=develop', '', who);
      for (const r of [post, show, list]) {
        assert.equal(r.code, 403, r.body);
        assert.ok(r.body.includes('DAEMON-403'), r.body);
      }
    }
  } finally {
    await w.dispose();
  }
});

test('only the newest analyses of a lane are kept', T, async () => {
  const w = await new World().start();
  try {
    w.hub.runSummaries = [summary(1), summary(2), summary(3)];
    let clock = Date.parse('2026-12-21T00:00:00Z');
    w.face.ports.now = () => new Date((clock += 1000));
    const ids: string[] = [];
    for (let i = 0; i < 22; i++) ids.push((await start(w, {})).json.id);
    const kept = readdirSync(join(w.dataDir, 'lane-analyses')).filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -5)).sort();
    assert.deepEqual(kept, ids.slice(2).sort());
  } finally {
    await w.dispose();
  }
});
