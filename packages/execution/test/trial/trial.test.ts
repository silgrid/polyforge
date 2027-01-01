import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, test } from 'node:test';
import type { LaneHeader, LaneStep, LaneTrialPath } from '@polyforge/contract';
import { runTrial } from '../../src/index.ts';

const kept = process.env.TMPDIR;
const temp = mkdtempSync(join(tmpdir(), 'trial-test-'));
process.env.TMPDIR = temp;
after(() => {
  if (kept === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = kept;
  rmSync(temp, { recursive: true, force: true });
});
afterEach(() => assert.deepEqual(readdirSync(temp), [], 'a trial leaves nothing in the temporary directory'));

const step = (id: string, more: Partial<LaneStep> = {}): LaneStep => ({ id, run: 'session', brief: `${id}.md`, ...more });
const build = step('build', { owes: [{ file: 'artifacts/plan.md' }] });
const review = step('review', { metric: 'review', back: ['build'], owes: [{ handoff: 'verdict' }] });
const sync: LaneStep = { id: 'sync', run: 'tool:sync' };
const verify = step('verify', { back: ['build'], owes: [{ evidence: 'plan-light' }] });
const merge: LaneStep = { id: 'merge', run: 'tool:merge', back: ['sync'] };
const lane = (steps: LaneStep[], more: Partial<LaneHeader> = {}): LaneHeader =>
  ({ format: 1, lane: 'demo', summary: 'demo', done: [{ handoff: 'verdict' }, { evidence: 'plan-light' }], steps, ...more });
const good = lane([build, review, sync, verify, merge]);
const script = {
  normal: '[{build: {code: true}}, review, sync, verify, merge]',
  rework: '[{build: {code: true}}, {review: {handoff: {verdict: redo}}}, {build: {code: true}}, review, sync, verify, merge]',
  failed: '[{build: {code: true}}, review, sync, {verify: {red: [plan-light]}}, {build: {code: true}}, review, sync, verify, merge]',
  empty: '[build, review, sync, verify, merge]',
};
const run = (header: LaneHeader, change: Partial<typeof script> = {}) =>
  runTrial({ header, trial: Object.entries({ ...script, ...change }).map(([key, value]) => `${key}: ${value}`).join('\n') });
async function row(header: LaneHeader, path: LaneTrialPath, text = script[path]) {
  const { paths } = await run(header, { normal: 'x', rework: 'x', failed: 'x', empty: 'x', [path]: text });
  return paths.find(p => p.path === path)!;
}
const failure = async (...args: Parameters<typeof row>) => {
  const { status, at, engine, extra } = await row(...args);
  assert.equal(status, 'fail');
  return { at, engine, extra };
};

test('a sound workflow passes on all four paths and the merge check really ran', async () => {
  const { ok, missing, paths, problems } = await run(good);
  assert.deepEqual({ ok, missing, problems }, { ok: true, missing: false, problems: [] });
  assert.deepEqual(paths.map(p => [p.path, p.status, p.end, p.mergeChecks]),
    [['normal', 'pass', 'done', 1], ['rework', 'pass', 'done', 1], ['failed', 'pass', 'done', 1], ['empty', 'pass', 'done', 0]]);
});

test('no trial data is said as such', async () => {
  const { ok, missing, paths, problems, words } = await runTrial({ header: good });
  assert.deepEqual({ ok, missing, paths, problems }, { ok: false, missing: true, paths: [], problems: [] });
  assert.equal(words?.engine, '真工单的检查');
});

test('a sync after the verification stops at the merge: the verified code is not the newest', async () => {
  const late = lane([build, review, verify, sync, merge]);
  assert.deepEqual(await failure(late, 'normal', '[{build: {code: true}}, review, verify, sync, merge]'), {
    at: 'merge', extra: [],
    engine: ['缺 evidence:plan-light：最后一次跑在第 2 版代码，现在是第 3 版代码', '缺 merge:code：要合入的提交第 3 版代码没有验证过'],
  });
});

test('code only a late sync brought in is refused at the merge as well', async () => {
  const late = lane([build, review, verify, sync, merge]);
  const { at, engine } = await failure(late, 'normal', '[build, review, verify, {sync: {code: true}}, merge]');
  assert.equal(at, 'merge');
  assert.match(engine.join(), /缺 merge:code：要合入的提交第 2 版代码没有验证过/);
});

test('reaching the merge with nothing to merge is no trial of it, except on the empty path', async () => {
  const why = { at: 'merge', engine: [], extra: ['走到合并时没有东西要合，合并检查等于没跑'] };
  assert.deepEqual(await failure(good, 'normal', script.empty), why);
  assert.deepEqual(await failure(good, 'normal', '[build, review, {sync: {code: false}}, verify, merge]'), why);
  assert.equal((await row(good, 'normal', '[build, review, {sync: {code: true}}, verify, merge]')).mergeChecks, 1);
});

test('what done asks for and no step of a path delivers fails at the end', async () => {
  const fix = step('fix', { owes: [{ file: 'artifacts/fix.md' }] });
  const some = lane([build, fix, review, sync, verify, merge], { done: [{ file: 'artifacts/fix.md' }] });
  assert.deepEqual(await failure(some, 'empty'), { at: 'merge', extra: [], engine: ['缺 file:artifacts/fix.md：没有这个文件'] });
  assert.equal((await row(some, 'empty', '[build, fix, review, sync, verify, merge]')).status, 'pass');
});

test('a step that hands off as done with something missing stops there', async () => {
  assert.deepEqual(await failure(good, 'normal', "[{build: {code: true, missing: ['file:artifacts/plan.md']}}, review, sync, verify, merge]"),
    { at: 'build', engine: [], extra: ['build 少交了 file:artifacts/plan.md，启动智能体按手册会退回去补'] });
  assert.equal((await row(good, 'normal', "[{build: {status: ask, missing: ['file:artifacts/plan.md']}}, {build: {code: true}}, review, sync, verify, merge]")).status, 'pass');
});

test('sending the work back more often than max_rework is stopped by the engine; going back to a tool step is no rework', async () => {
  const again = '{review: {handoff: {verdict: redo}}}, {build: {code: true}}, ';
  const text = `[{build: {code: true}}, ${again.repeat(2)}review, sync, verify, merge]`;
  assert.deepEqual(await failure({ ...good, max_rework: 1 }, 'rework', text), { at: 'review', extra: [], engine: ['返工超过 1 次，引擎停下'] });
  assert.equal((await row(good, 'rework', text)).status, 'pass');
  const moved = '[{build: {code: true}}, review, sync, verify, {merge: {status: fail}}, sync, verify, merge]';
  assert.equal((await row({ ...good, max_rework: 0 }, 'normal', moved)).mergeChecks, 2);
  assert.deepEqual((await failure(good, 'rework', moved)).extra, ['这条路没有返工：要有一步往回走到会话步骤']);
});

test('going back needs the arrow in back', async () => {
  const oneWay = lane([build, { ...review, back: undefined }, sync, verify, merge]);
  assert.deepEqual(await failure(oneWay, 'rework'), { at: 'review', engine: [], extra: ['流程图上没有这条返工箭头：review 的 back 里没有 build'] });
});

test('"the first step, then ask" is not enough for a rework or a failure, and the normal path must finish', async () => {
  assert.deepEqual(await failure(good, 'rework', '[build, ask]'),
    { at: 'build', engine: [], extra: ['这条路要走到完成，不能停在 ask', '这条路没有返工：要有一步往回走到会话步骤'] });
  assert.deepEqual((await failure(good, 'failed', '[build, ask]')).extra, ['这条路没有一步失败：至少一步写 status: fail、red，或 verdict 不是 merge']);
  assert.deepEqual((await failure(good, 'normal', '[build, fail]')).extra, ['这条路要走到完成，不能停在 fail']);
  assert.deepEqual([(await row(good, 'failed', '[{build: {status: fail}}, fail]')).status, (await row(good, 'empty', '[ask]')).end], ['pass', 'ask']);
});

test('a path that does not apply gives a reason, which the normal path and a workflow that can rework may not', async () => {
  const empty = await row(good, 'empty', '每张票都有东西做');
  assert.deepEqual([empty.status, empty.reason], ['na', '每张票都有东西做']);
  assert.deepEqual((await failure(good, 'normal', '没有')).extra, ['正常这条路不能写不适用']);
  assert.deepEqual((await failure(good, 'rework', '没有')).extra, ['review 能退回会话步骤，返工这条路不能写不适用']);
  assert.equal((await row(lane([build, sync, { ...merge }], { done: [] }), 'rework', '只退回同步')).status, 'na');
});

test('a user who ignores .polyforge/ in every repository can still run a trial', async t => {
  const home = process.env.HOME, own = mkdtempSync(join(kept ?? '/tmp', 'trial-home-'));
  t.after(() => { process.env.HOME = home; rmSync(own, { recursive: true, force: true }); });
  writeFileSync(join(own, 'ignore'), '.polyforge/\n');
  writeFileSync(join(own, '.gitconfig'), `[core]\n\texcludesfile = ${join(own, 'ignore')}\n`);
  process.env.HOME = own;
  assert.equal((await row(good, 'normal')).status, 'pass');
});

test('a step no path walks is named', async () => {
  const { ok, paths, problems } = await run(lane([...good.steps, step('deploy')]));
  assert.deepEqual([ok, problems, paths.every(p => p.status === 'pass')], [false, ['没有一条路走到 deploy'], true]);
});

test('an unknown step or a handoff the engine refuses fails its own path at that place', async () => {
  const renamed = await failure(good, 'rework', '[build, reviews]');
  assert.deepEqual([renamed.at, renamed.engine], ['reviews', []]);
  assert.match(renamed.extra.join(), /试跑数据里的 reviews 在工作流里没有了/);
  assert.match((await failure(good, 'normal', '[{review: {handoff: {verdict: maybe}}}]')).extra.join(), /review 的交接不合格式.*verdict: maybe/);
});

test('a trial defaults owed fields from pass then in, and counts a non-passing declared field as a failed path', async () => {
  const check = step('check', { back: ['build'], owes: [{ handoff: 'ok' }], fields: { ok: { in: ['yes', 'no'], pass: ['yes'] } } });
  const custom = lane([build, check, sync, verify, merge], { done: [{ handoff: 'ok' }, { evidence: 'plan-light' }] });
  const { ok, paths } = await run(custom, {
    normal: '[{build: {code: true}}, check, sync, verify, merge]',
    rework: '[{build: {code: true}}, {check: {handoff: {ok: no}}}, {build: {code: true}}, check, sync, verify, merge]',
    failed: '[{build: {code: true}}, {check: {handoff: {ok: no}}}, fail]',
    empty: '[build, check, sync, verify, merge]',
  });
  assert.equal(ok, true, JSON.stringify(paths));
  assert.deepEqual(paths.map(p => [p.path, p.status]), [['normal', 'pass'], ['rework', 'pass'], ['failed', 'pass'], ['empty', 'pass']]);
});

test('a trial without pass picks the first in value that passes the ticket default rule', async () => {
  const reversed = step('review', { metric: 'review', back: ['build'], owes: [{ handoff: 'verdict' }], fields: { verdict: { in: ['redo', 'merge'] } } });
  const custom = lane([build, reversed, sync, verify, merge]);
  const { ok, paths } = await run(custom);
  assert.equal(ok, true, JSON.stringify(paths));
  assert.equal(paths.find(p => p.path === 'normal')?.status, 'pass');
});

test('a dual-use lane routes to the plain engine without git (including red), or to a ticket trial when trial data writes code', async t => {
  const draft = step('draft', { owes: [{ evidence: 'lint' }] });
  const checkStep = step('check', { back: ['draft'] });
  const dual: LaneHeader = { format: 1, lane: 'notes', summary: 'notes', steps: [draft, checkStep] };

  const savedPath = process.env.PATH;
  t.after(() => { process.env.PATH = savedPath; });
  process.env.PATH = '';
  const plain = await runTrial({
    header: dual,
    trial: 'normal: [draft, check]\nrework: [draft, {check: {status: fail}}, draft, check]\nfailed: [draft, {check: {status: fail}}, ask]\nempty: [{draft: {status: ask}}, ask]\n',
  });
  assert.deepEqual([plain.ok, plain.words], [true, undefined]);

  const withRed = await runTrial({
    header: dual,
    trial: 'normal: [draft, check]\nrework: [draft, {check: {status: fail}}, draft, check]\nfailed: [{draft: {red: [lint]}}, ask]\nempty: [{draft: {status: ask}}, ask]\n',
  });
  assert.deepEqual([withRed.ok, withRed.words], [true, undefined]);

  process.env.PATH = savedPath;
  const badCodeType = await runTrial({
    header: dual,
    trial: 'normal: [{draft: {code: 1}}, check]\nrework: [draft, {check: {status: fail}}, draft, check]\nfailed: [draft, {check: {status: fail}}, ask]\nempty: [{draft: {status: ask}}, ask]\n',
  });
  const badRow = badCodeType.paths.find(p => p.path === 'normal')!;
  assert.deepEqual([badCodeType.ok, badCodeType.words?.engine, badRow.status, badRow.at], [false, '真工单的检查', 'fail', 'draft']);
  assert.match(badRow.extra[0]!, /draft 的 code 只能写 true、false/);

  const withCode = await runTrial({
    header: dual,
    trial: 'normal: [{draft: {code: true}}, check]\nrework: [draft, {check: {status: fail}}, draft, check]\nfailed: [draft, {check: {status: fail}}, ask]\nempty: [{draft: {status: ask}}, ask]\n',
  });
  assert.deepEqual([withCode.ok, withCode.words?.engine], [true, '真工单的检查']);
});

test('a ticket trial accepts a script step owing plan-light evidence and rejects a no-evidence script before merge', async () => {
  const scriptVerify: LaneStep = {
    id: 'verify',
    run: 'scripts/verify.ts',
    budget: '30m',
    back: ['build'],
    owes: [{ file: 'artifacts/verify/report.md' }, { evidence: 'plan-light' }],
  };
  const verifiedLane = lane([build, review, sync, scriptVerify, merge], {
    done: [{ handoff: 'verdict' }, { file: 'artifacts/verify/report.md' }, { evidence: 'plan-light' }],
  });
  const okTrial = await run(verifiedLane, {
    failed: '[{build: {code: true}}, review, sync, {verify: {red: [plan-light], status: fail}}, {build: {code: true}}, review, sync, verify, merge]',
  });
  assert.equal(okTrial.ok, true, JSON.stringify(okTrial));

  const notifyOnly: LaneStep = { id: 'notify', run: 'scripts/notify.ts', budget: '5m', owes: [{ handoff: 'sent' }] };
  const unverifiedLane = lane([sync, notifyOnly, merge], { done: [{ handoff: 'sent' }] });
  const bad = await failure(unverifiedLane, 'normal', '[{sync: {code: true}}, notify, merge]');
  assert.equal(bad.at, 'merge');
  assert.match(bad.engine.join(), /缺 merge:code：要合入的提交第 2 版代码没有验证过/);

  const selfNamedEvidence: LaneStep = { id: 'notify', run: 'scripts/notify.ts', budget: '5m', owes: [{ evidence: 'notify' }] };
  const selfNamedLane = lane([sync, selfNamedEvidence, merge], { done: [{ evidence: 'notify' }] });
  const badSelf = await failure(selfNamedLane, 'normal', '[{sync: {code: true}}, notify, merge]');
  assert.equal(badSelf.at, 'merge');
  assert.match(badSelf.engine.join(), /缺 merge:code：要合入的提交第 2 版代码没有验证过/);
});
