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

test('a session-only lane enforces declared fields rules while caller parts can add custom field rules', async () => {
  const draft: LaneStep = { id: 'draft', run: 'session', brief: 'steps/draft.md' };
  const checkStep: LaneStep = {
    id: 'check', run: 'session', brief: 'steps/check.md', back: ['draft'],
    owes: [{ handoff: 'ok' }], fields: { ok: { in: ['yes', 'no'], pass: ['yes'] } },
  };
  const header: LaneHeader = { format: 1, lane: 'notes-review', summary: 'notes', done: [{ handoff: 'ok' }], steps: [draft, checkStep] };

  const bad = await runTrial({
    header,
    trial: [
      'normal: [draft, {check: {handoff: {ok: maybe}}}]',
      'rework: [draft, {check: {handoff: {ok: no}}}, draft, {check: {handoff: {ok: yes}}}]',
      'failed: [draft, {check: {status: fail}}, ask]',
      'empty: [{draft: {status: ask}}, ask]',
    ].join('\n'),
  });
  const badRow = bad.paths.find(p => p.path === 'normal')!;
  assert.deepEqual([badRow.status, badRow.at], ['fail', 'check']);
  assert.match(badRow.extra[0]!, /check 的交接不合格式.*Invalid ok/);

  const builtIn = await runTrial({
    header,
    trial: [
      'normal: [draft, check]',
      'rework: [draft, {check: {handoff: {ok: no}}}, draft, check]',
      'failed: [draft, {check: {handoff: {ok: no}}}, ask]',
      'empty: [{draft: {status: ask}}, ask]',
    ].join('\n'),
  });
  assert.equal(builtIn.ok, true);

  const customStep: LaneStep = { id: 'review', run: 'session', brief: 'steps/review.md', back: ['draft'], owes: [{ handoff: 'verdict' }] };
  const customHeader: LaneHeader = { format: 1, lane: 'notes-custom', summary: 'notes', done: [{ handoff: 'verdict' }], steps: [draft, customStep] };
  const withParts = await runTrial({
    header: customHeader,
    trial: [
      'normal: [draft, review]',
      'rework: [draft, {review: {handoff: {verdict: redo}}}, draft, review]',
      'failed: [draft, {review: {handoff: {verdict: redo}}}, ask]',
      'empty: [{draft: {status: ask}}, ask]',
    ].join('\n'),
  }, {
    checkFields: (_step, fields) => {
      if (fields.verdict && !['merge', 'redo'].includes(fields.verdict)) throw new Error('Invalid verdict');
    },
    fieldPass: (name, value) => name === 'verdict' && value === 'redo' ? '评审结论是 redo' : undefined,
    defaultField: (_step, name) => name === 'verdict' ? 'merge' : 'trial',
    failing: (_step, { status, red, handoff }) => status === 'fail' || !!red?.length || (!!handoff?.verdict && handoff.verdict !== 'merge'),
  });
  assert.equal(withParts.ok, true);
});

test('a script step trial generates multiple owed evidence rows and enforces red and missing on script steps', async () => {
  const probe: LaneStep = {
    id: 'probe',
    run: 'scripts/probe.ts',
    budget: '5m',
    owes: [{ file: 'artifacts/probe.json' }, { evidence: 'unit' }, { evidence: 'lint' }, { handoff: 'count' }],
  };
  const explain: LaneStep = { id: 'explain', run: 'session', brief: 'steps/explain.md', back: ['probe'] };
  const patrol: LaneHeader = {
    format: 1,
    lane: 'patrol',
    summary: 'probe and explain',
    done: [{ file: 'artifacts/probe.json' }, { evidence: 'unit' }, { evidence: 'lint' }, { handoff: 'count' }],
    steps: [probe, explain],
  };

  const good = await runTrial({
    header: patrol,
    trial: [
      'normal: [probe]',
      'rework: 没有会话返工',
      'failed: [{probe: {red: [lint], status: fail}}, explain, probe]',
      'empty: [{probe: {handoff: {count: 0}}}, ask]',
    ].join('\n'),
  });
  assert.equal(good.ok, true, JSON.stringify(good));

  const redNormal = await runTrial({
    header: patrol,
    trial: [
      'normal: [{probe: {red: [lint]}}]',
      'rework: 没有会话返工',
      'failed: [{probe: {red: [lint], status: fail}}, explain, probe]',
      'empty: [{probe: {handoff: {count: 0}}}, ask]',
    ].join('\n'),
  });
  const redRow = redNormal.paths.find(p => p.path === 'normal')!;
  assert.equal(redRow.status, 'fail');
  assert.match(redRow.engine[0]!, /缺 evidence:lint.*没通过/);

  const missingEvidence = await runTrial({
    header: patrol,
    trial: [
      "normal: [{probe: {missing: ['evidence:lint']}}]",
      'rework: 没有会话返工',
      'failed: [{probe: {red: [lint], status: fail}}, explain, probe]',
      'empty: [{probe: {handoff: {count: 0}}}, ask]',
    ].join('\n'),
  });
  const missRow = missingEvidence.paths.find(p => p.path === 'normal')!;
  assert.deepEqual([missRow.status, missRow.at, missRow.extra], [
    'fail', 'probe', ['probe 少交了 evidence:lint，启动智能体按手册会退回去补'],
  ]);

  const noLaneDone: LaneHeader = {
    format: 1,
    lane: 'patrol-no-done',
    summary: 'probe without lane done',
    steps: [probe, explain],
  };
  const redWithoutDone = await runTrial({
    header: noLaneDone,
    trial: [
      'normal: [{probe: {red: [lint]}}]',
      'rework: 没有会话返工',
      'failed: [{probe: {red: [lint], status: fail}}, explain, probe]',
      'empty: [{probe: {handoff: {count: 0}}}, ask]',
    ].join('\n'),
  });
  const redNoDoneRow = redWithoutDone.paths.find(p => p.path === 'normal')!;
  assert.equal(redNoDoneRow.status, 'fail');
  assert.equal(redNoDoneRow.at, 'probe');
  assert.match(redNoDoneRow.engine[0]!, /缺 evidence:lint.*没通过/);
});
