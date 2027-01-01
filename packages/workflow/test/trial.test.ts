import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, test } from 'node:test';
import type { LaneHeader, LaneStep } from '@polyforge/contract';
import { runTrial } from '../index.ts';

const kept = process.env.TMPDIR;
const temp = mkdtempSync(join(tmpdir(), 'engine-trial-test-'));
process.env.TMPDIR = temp;
after(() => {
  if (kept === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = kept;
  rmSync(temp, { recursive: true, force: true });
});
afterEach(() => assert.deepEqual(readdirSync(temp), [], 'an engine trial leaves nothing in the temporary directory'));

const fetchStep: LaneStep = { id: 'fetch', run: 'scripts/fetch.ts', budget: '5m', owes: [{ file: 'artifacts/raw.json' }, { handoff: 'count' }] };
const summarize: LaneStep = { id: 'summarize', run: 'session', brief: 'steps/summarize.md', owes: [{ file: 'artifacts/summary.md' }, { evidence: 'check-summary' }] };
const deliver: LaneStep = { id: 'deliver', run: 'scripts/deliver.ts', budget: '5m', back: ['summarize'], owes: [{ handoff: 'sent' }] };

const digest: LaneHeader = {
  format: 1,
  lane: 'digest',
  summary: '拉数据、写摘要、脚本收尾',
  done: [{ file: 'artifacts/summary.md' }, { evidence: 'check-summary' }, { handoff: 'sent' }],
  steps: [fetchStep, summarize, deliver],
};

const script = [
  'normal: [fetch, summarize, deliver]',
  'rework: [fetch, summarize, {deliver: {status: fail}}, summarize, deliver]',
  'failed: [fetch, {summarize: {red: [check-summary]}}, ask]',
  'empty: [{fetch: {handoff: {count: 0}}}, ask]',
].join('\n');

test('a non-code workflow passes its engine trial on all four paths with no git on PATH', async t => {
  const savedPath = process.env.PATH;
  t.after(() => { process.env.PATH = savedPath; });
  process.env.PATH = '';

  const { ok, missing, paths, problems } = await runTrial({ header: digest, trial: script });
  assert.deepEqual({ ok, missing, problems }, { ok: true, missing: false, problems: [] });
  assert.deepEqual(
    paths.map(p => [p.path, p.status, p.steps, p.end, p.mergeChecks]),
    [
      ['normal', 'pass', ['fetch', 'summarize', 'deliver'], 'done', 0],
      ['rework', 'pass', ['fetch', 'summarize', 'deliver', 'summarize', 'deliver'], 'done', 0],
      ['failed', 'pass', ['fetch', 'summarize'], 'ask', 0],
      ['empty', 'pass', ['fetch'], 'ask', 0],
    ],
  );
});

test('an engine trial enforces done evidence, rework limit, back arrows, missing owes and refuses code flags', async () => {
  const redEnd = await runTrial({
    header: digest,
    trial: [
      'normal: [fetch, {summarize: {red: [check-summary]}}, deliver]',
      'rework: [fetch, summarize, {deliver: {status: fail}}, summarize, deliver]',
      'failed: [fetch, {summarize: {red: [check-summary]}}, ask]',
      'empty: [{fetch: {handoff: {count: 0}}}, ask]',
    ].join('\n'),
  });
  const normal = redEnd.paths.find(p => p.path === 'normal')!;
  assert.equal(normal.status, 'fail');
  assert.equal(normal.at, 'deliver');
  assert.match(normal.engine[0]!, /^缺 evidence:check-summary：true 没通过（退出码 1，证据 summarize@\d+）$/);

  const missingOwe = await runTrial({
    header: digest,
    trial: [
      "normal: [fetch, {summarize: {missing: ['file:artifacts/summary.md']}}, deliver]",
      'rework: [fetch, summarize, {deliver: {status: fail}}, summarize, deliver]',
      'failed: [fetch, {summarize: {red: [check-summary]}}, ask]',
      'empty: [{fetch: {handoff: {count: 0}}}, ask]',
    ].join('\n'),
  });
  const missingRow = missingOwe.paths.find(p => p.path === 'normal')!;
  assert.deepEqual([missingRow.status, missingRow.at, missingRow.extra], [
    'fail', 'summarize', ['summarize 少交了 file:artifacts/summary.md，启动智能体按手册会退回去补'],
  ]);

  const noBack = await runTrial({
    header: { ...digest, steps: [fetchStep, summarize, { ...deliver, back: undefined }] },
    trial: script,
  });
  const noBackRow = noBack.paths.find(p => p.path === 'rework')!;
  assert.deepEqual([noBackRow.status, noBackRow.at, noBackRow.extra], [
    'fail', 'deliver', ['流程图上没有这条退回箭头：deliver 的 back 里没有 summarize'],
  ]);

  const tooMany = await runTrial({
    header: { ...digest, max_rework: 1 },
    trial: [
      'normal: [fetch, summarize, deliver]',
      'rework: [fetch, summarize, {deliver: {status: fail}}, summarize, {deliver: {status: fail}}, summarize, deliver]',
      'failed: [fetch, {summarize: {red: [check-summary]}}, ask]',
      'empty: [{fetch: {handoff: {count: 0}}}, ask]',
    ].join('\n'),
  });
  const rework = tooMany.paths.find(p => p.path === 'rework')!;
  assert.deepEqual([rework.status, rework.at, rework.engine], ['fail', 'deliver', ['退回超过 1 次，引擎停下']]);

  const badCode = await runTrial({
    header: digest,
    trial: [
      'normal: [fetch, {summarize: {code: true}}, deliver]',
      'rework: [fetch, summarize, {deliver: {status: fail}}, summarize, deliver]',
      'failed: [fetch, {summarize: {red: [check-summary]}}, ask]',
      'empty: [{fetch: {handoff: {count: 0}}}, ask]',
    ].join('\n'),
  });
  const codeRow = badCode.paths.find(p => p.path === 'normal')!;
  assert.deepEqual([codeRow.status, codeRow.at], ['fail', 'summarize']);
  assert.match(codeRow.extra[0]!, /有不认识的写法 code/);
});

test('a session-only review lane enforces shared handoff validation while verdict defaults and failure rules come from caller parts', async () => {
  const draft: LaneStep = { id: 'draft', run: 'session', brief: 'steps/draft.md' };
  const review: LaneStep = {
    id: 'review', run: 'session', brief: 'steps/review.md', metric: 'review', back: ['draft'],
    owes: [{ handoff: 'verdict' }], fields: { verdict: { in: ['merge', 'fixup', 'redo'], pass: ['merge'] } },
  };
  const header: LaneHeader = { format: 1, lane: 'notes-review', summary: 'notes', done: [{ handoff: 'verdict' }], steps: [draft, review] };

  const bad = await runTrial({
    header,
    trial: [
      'normal: [draft, {review: {handoff: {verdict: maybe}}}]',
      'rework: [draft, {review: {handoff: {verdict: redo}}}, draft, {review: {handoff: {verdict: merge}}}]',
      'failed: [draft, {review: {status: fail}}, ask]',
      'empty: [{draft: {status: ask}}, ask]',
    ].join('\n'),
  });
  const badRow = bad.paths.find(p => p.path === 'normal')!;
  assert.deepEqual([badRow.status, badRow.at], ['fail', 'review']);
  assert.match(badRow.extra[0]!, /review 的交接不合格式.*Invalid verdict/);

  const noRules = await runTrial({
    header,
    trial: [
      'normal: [draft, review]',
      'rework: [draft, {review: {handoff: {verdict: redo}}}, draft, {review: {handoff: {verdict: merge}}}]',
      'failed: [draft, {review: {handoff: {verdict: redo}}}, ask]',
      'empty: [{draft: {status: ask}}, ask]',
    ].join('\n'),
  });
  assert.equal(noRules.ok, false);
  assert.match(noRules.paths.find(p => p.path === 'normal')!.extra[0]!, /Invalid verdict/);
  assert.match(noRules.paths.find(p => p.path === 'failed')!.extra[0]!, /这条路没有一步失败/);

  const withParts = await runTrial({
    header,
    trial: [
      'normal: [draft, review]',
      'rework: [draft, {review: {handoff: {verdict: redo}}}, draft, review]',
      'failed: [draft, {review: {handoff: {verdict: redo}}}, ask]',
      'empty: [{draft: {status: ask}}, ask]',
    ].join('\n'),
  }, {
    defaultField: (_step, name) => name === 'verdict' ? 'merge' : 'trial',
    failing: (_step, { status, red, handoff }) => status === 'fail' || !!red?.length || (!!handoff?.verdict && handoff.verdict !== 'merge'),
  });
  assert.equal(withParts.ok, true);
});
