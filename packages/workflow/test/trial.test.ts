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
    'fail', 'deliver', ['流程图上没有这条返工箭头：deliver 的 back 里没有 summarize'],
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
  assert.deepEqual([rework.status, rework.at, rework.engine], ['fail', 'deliver', ['返工超过 1 次，引擎停下']]);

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
