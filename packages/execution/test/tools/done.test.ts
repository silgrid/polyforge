import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { LaneHeader } from '@polyforge/contract';
import type { Evidence } from '@polyforge/workflow/host';
import { commit, git, save, world } from './world.ts';

const FAST = ['sh', '-c', 'make fast'], FULL = ['sh', '-c', 'make full'];
const OLD = '3f2a91c'.padEnd(40, '0');
const steps: LaneHeader['steps'] = [
  { id: 'build', run: 'session', brief: 'build.md' },
  { id: 'judge', run: 'session', brief: 'judge.md', metric: 'review', owes: [{ handoff: 'verdict' }] },
  { id: 'prove', run: 'session', brief: 'prove.md', owes: [{ file: 'artifacts/report.md' }, { evidence: 'plan-light' }, { evidence: 'suite' }] },
  { id: 'publish', run: 'tool:publish' }, { id: 'land', run: 'tool:merge' },
];
type Row = Partial<Evidence> & { sha?: string };

async function claimed(t: TestContext, done?: LaneHeader['done'], settings = {}) {
  const item: { attrs: Record<string, unknown> } = { attrs: { wrap_report: { summary: 'ok' } } };
  const w = world(t, { format: 1, lane: 'demo', summary: 'example', ...(done && { done }), steps }, { workItem: async () => item });
  const claim = w.options.claim!;
  w.options.claim = async id => ({ ...await claim(id), settings });
  await w.start();
  const { guard, wi, repo, dir } = w;
  let n = 0;
  const head = () => git(repo, 'rev-parse', 'HEAD');
  const change = () => { save(repo, '.polyforge/verify-scope.conf', `check=quick|fast|make fast\ncheck=all|full|make full\n# ${++n}\n`); return commit(repo); };
  const start = (step: string) => guard.apply(wi, { kind: 'step.started', step, session: 's' });
  const hand = (body = 'ok', status: 'done' | 'fail' = 'done') => w.tools.call(w.worker, '/step/handoff', { status, body });
  const round = async (step: string, ...rows: Row[]) => { await start(step); for (const row of rows) ran(row); await hand(); };
  function ran({ sha, ...row }: Row) {
    const run = guard.get(wi);
    const full = { id: `e${++n}`, step: run.step, round: run.round, session: 's', label: 'suite', argv: ['npm', 'test'], cwd: repo, exit: 0,
      heads: { r: { head: sha ?? head(), clean: true } }, ...row };
    appendFileSync(join(dir, 'evidence.jsonl'), JSON.stringify(full) + '\n');
    return full.id;
  }
  async function tool(kind: 'merge' | 'publish', repos: object[]) {
    await guard.apply(wi, { kind: 'tool.started', tool: kind, step: kind === 'merge' ? 'land' : 'publish' });
    await guard.apply(wi, { kind: 'tool.done', tool: kind, result: { status: 'merged', repos } });
  }
  const close = (more = {}) => w.tools.call({ kind: 'butler', wi }, '/run/decide', { wi, action: 'done', why: '交付完成', expect: guard.get(wi), ...more });
  const state = () => JSON.stringify([readFileSync(join(dir, 'ledger.jsonl'), 'utf8'), guard.get(wi), w.calls, w.events]);
  async function refused(lines: string[], more = {}) {
    const before = state();
    const count = lines.filter(line => line.startsWith('- 缺 ')).length;
    await assert.rejects(close(more), { code: 'DAEMON-409', detail: [`完成检查没过，缺 ${count} 项`, ...lines].join('\n') });
    assert.equal(state(), before);
  }
  async function closed(checks: string[], more = {}) {
    const result = await close(more) as Awaited<ReturnType<typeof close>> & { checks: string[] };
    assert.deepEqual([result.run.status, result.checks], ['done', checks]);
  }
  return { ...w, item, head, change, start, hand, round, ran, tool, close, refused, closed };
}
const wrapped = '- 有 wrap_report';

test('a lane without done, or frozen before it existed, answers only for the common items', async t => {
  const w = await claimed(t);
  await w.round('prove', { exit: 1 });
  w.item.attrs = {};
  await w.refused(['- 缺 wrap_report：还没登记收尾，先执行 pf run wrap']);
  w.item.attrs = { wrap_report: {} };
  await w.closed([wrapped]);
});

test('a file, a stale plan and the wrap report read as the fixed lines', async t => {
  const w = await claimed(t, [{ evidence: 'plan-light' }, { file: 'artifacts/report.md' }]);
  const now = w.change();
  await w.round('prove', { label: 'plan-light', argv: FAST, sha: OLD });
  await w.refused([`- 缺 evidence:plan-light：最后一次跑在 3f2a91c，现在是 ${now.slice(0, 7)}`,
    '- 缺 file:artifacts/report.md：没有这个文件', wrapped]);
  await w.round('prove', { label: 'plan-light', argv: FAST }, { label: 'plan-light', argv: FULL });
  save(w.dir, 'artifacts/report.md', 'verified');
  await w.closed(['- 有 evidence:plan-light', '- 有 file:artifacts/report.md', wrapped]);
});

test('plan evidence: every command of the current plan ran and its last run passes', async t => {
  const plan = { label: 'plan-light' };
  const w = await claimed(t, [{ evidence: 'plan-light' }]);
  w.change();
  await w.round('prove');
  await w.refused(['- 缺 evidence:plan-light：步骤 prove 没有跑过', wrapped]);
  await w.round('prove', { ...plan, argv: FAST, sha: OLD, exit: 1 }, { ...plan, argv: FAST });
  await w.refused(['- 缺 evidence:plan-light：make full 没跑（仓 r）', wrapped]);
  await w.start('prove');
  w.ran({ ...plan, argv: FULL, unit: 'x' });
  w.ran({ ...plan, argv: ['sh', '-c', 'make other'], unit: 'x', exit: 1 });
  const red = w.ran({ ...plan, argv: FULL, exit: 2 });
  await w.hand();
  await w.refused([`- 缺 evidence:plan-light：make full 没通过（仓 r，退出码 2，证据 ${red}）`, wrapped]);
  await w.round('prove', { ...plan, argv: FULL });
  await w.closed(['- 有 evidence:plan-light', wrapped]);
});

test('an empty plan is enough and says so; a plan that cannot be made is a missing item', async t => {
  const w = await claimed(t, [{ evidence: 'plan-light' }]);
  save(w.dir, 'artifacts/build/change-analysis.json', '{"tests":[{"repo":"r"}]}');
  await w.refused(['- 缺 evidence:plan-light：计划算不出来：Invalid supplement a1', wrapped]);
  save(w.dir, 'artifacts/build/change-analysis.json', '{}');
  await w.closed(['- 有 evidence:plan-light：当前计划里没有要跑的命令', wrapped]);
});

test('a repository with no analyzer stops completion until waived, while a configured doc-only change passes', async t => {
  const unconfigured = await claimed(t, [{ evidence: 'plan-light' }]);
  unconfigured.options.mailbox!.ownerMessage = async (_, id) => id === 'mine' ? { ref: { wi: unconfigured.wi } } : undefined;
  save(unconfigured.repo, 'go.mod', 'module example.invalid/r\n');
  save(unconfigured.repo, 'package.json', '{}');
  commit(unconfigured.repo);
  await unconfigured.refused(['- 缺 evidence:plan-light：这个仓库没有检查配置', wrapped]);
  await unconfigured.closed([wrapped], { perOwner: 'mine' });

  const configured = await claimed(t, [{ evidence: 'plan-light' }]);
  save(configured.repo, '.gitignore', 'node_modules/\n');
  save(configured.repo, 'go.mod', 'module example.invalid/r\n');
  save(configured.repo, 'package.json', '{}');
  save(configured.repo, '.polyforge/verify-scope.conf', 'stack=npm\nscoped_command=src/*|echo test\n');
  save(configured.repo, 'docs/note.md', 'docs\n');
  commit(configured.repo);
  save(configured.repo, 'node_modules/marker', 'installed');
  await configured.closed(['- 有 evidence:plan-light：当前计划里没有要跑的命令', wrapped]);
});

test('other evidence: the last run of each check in the last round decides', async t => {
  const missing = (why: string) => [`- 缺 evidence:suite：${why}`, wrapped];
  const red = (id: string, name: string) => missing(`${name} 没通过（仓 r，退出码 1，证据 ${id}）`);
  const w = await claimed(t, [{ evidence: 'suite' }]);
  await w.refused(missing('步骤 prove 最后一轮没有跑过'));
  await w.round('build', {});
  await w.refused(missing('步骤 prove 最后一轮没有跑过'));
  await w.round('prove', { sha: OLD });
  await w.refused(missing(`最后一次跑在 3f2a91c，现在是 ${w.head().slice(0, 7)}`));
  await w.start('prove');
  w.ran({});
  let bad = w.ran({ exit: 1 });
  await w.hand();
  await w.refused(red(bad, 'npm test'));
  await w.start('prove');
  bad = w.ran({ unit: 'a', argv: ['npm', 'run\n a'], exit: 1 });
  w.ran({ unit: 'b', argv: ['npm', 'run', 'a'] });
  w.ran({ argv: ['npm', 'run', 'a'] });
  await w.hand();
  await w.refused(red(bad, 'npm run a'));
  await w.start('prove');
  bad = w.ran({ argv: ['npm', 'tset'], exit: 1 });
  w.ran({});
  await w.hand();
  await w.refused(red(bad, 'npm tset'));
  await w.round('prove', { expect: 'fail' });
  await assert.rejects(w.close(), /npm test 没通过（仓 r，退出码 0，/);
  await w.round('prove', { sha: OLD, unit: 'z', exit: 1 }, { exit: 1 }, {}, { unit: 'a', argv: ['npm', 'tset'], exit: 1 },
    { unit: 'a', argv: ['npm', 'run', 'a'] }, { argv: ['npm', 'run', 'red'], expect: 'fail', exit: 1 });
  await w.closed(['- 有 evidence:suite', wrapped]);
});

test('a handoff field counts from the last done handoff, and a redo verdict does not', async t => {
  const missing = (why: string) => [`- 缺 handoff:verdict：${why}`, wrapped];
  const w = await claimed(t, [{ handoff: 'verdict' }]);
  await w.refused(missing('步骤 judge 没有交接'));
  await w.start('judge'); await w.hand('---\nverdict: merge\n---\nok', 'fail');
  await w.refused(missing('步骤 judge 最后一次交接是 fail'));
  await w.start('judge'); await w.hand('ok');
  await w.refused(missing('步骤 judge 最后一次交接没写 verdict'));
  await w.start('judge');
  await assert.rejects(w.hand('---\nverdict: bogus\n---\nno'), /Invalid verdict/);
  await w.hand('---\nverdict: redo\n---\nagain');
  await w.refused(missing('评审结论是 redo'));
  await w.start('judge'); await w.hand('---\nverdict: merge\n---\nok');
  w.change();
  await w.closed(['- 有 handoff:verdict', wrapped]);
});

test('a custom lane step owing verdict without metric or fields still refuses redo', async t => {
  const customSteps: LaneHeader['steps'] = [
    { id: 'judge', run: 'session', brief: 'judge.md', owes: [{ handoff: 'verdict' }] },
  ];
  const w = world(t, { format: 1, lane: 'demo', summary: 'example', done: [{ handoff: 'verdict' }], steps: customSteps },
    { workItem: async () => ({ attrs: { wrap_report: { summary: 'ok' } } }) });
  await w.start();
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'judge' });
  await w.tools.call(w.worker, '/step/handoff', { status: 'done', body: '---\nverdict: redo\n---\nagain' });
  await assert.rejects(
    w.tools.call({ kind: 'butler', wi: w.wi }, '/run/decide', { wi: w.wi, action: 'done', why: 'try', expect: w.guard.get(w.wi) }),
    /评审结论是 redo/,
  );
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'judge' });
  await w.tools.call(w.worker, '/step/handoff', { status: 'done', body: '---\nverdict: accept\n---\nok' });
  const done = await w.tools.call({ kind: 'butler', wi: w.wi }, '/run/decide', { wi: w.wi, action: 'done', why: 'ok', expect: w.guard.get(w.wi) }) as { run: { status: string } };
  assert.equal(done.run.status, 'done');
});

test('step fields on a regular step define custom values, review keeps the three verdicts, and new rows keep heads beside version and passed', async t => {
  const customSteps: LaneHeader['steps'] = [
    { id: 'judge', run: 'session', brief: 'judge.md', owes: [{ handoff: 'verdict' }], fields: { verdict: { in: ['ship', 'hold'], pass: ['ship'] } } },
    { id: 'review', run: 'session', brief: 'review.md', metric: 'review', owes: [{ handoff: 'verdict' }] },
    { id: 'prove', run: 'session', brief: 'prove.md', owes: [{ evidence: 'suite' }] },
  ];
  const w = world(t, { format: 1, lane: 'demo', summary: 'example', done: [{ handoff: 'verdict' }, { evidence: 'suite' }], steps: customSteps },
    { workItem: async () => ({ attrs: { wrap_report: { summary: 'ok' } } }) });
  await w.start();
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'review' });
  await assert.rejects(w.tools.call(w.worker, '/step/handoff', { status: 'done', body: '---\nverdict: ship\n---\nno' }), /Invalid verdict/);
  await w.tools.call(w.worker, '/step/handoff', { status: 'done', body: '---\nverdict: merge\n---\nok' });
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'judge' });
  await assert.rejects(w.tools.call(w.worker, '/step/handoff', { status: 'done', body: '---\nverdict: merge\n---\nno' }), /Invalid verdict/);
  const handed = await w.tools.call(w.worker, '/step/handoff', { status: 'done', body: '---\nverdict: hold\n---\nwait' }) as unknown as { version?: string; heads: Record<string, { head: string }> };
  assert.equal(handed.version, `r=${w.base}`);
  assert.equal(handed.heads.r.head, w.base);
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'prove' });
  const lease = await w.tools.call(w.worker, '/step/run', { phase: 'begin', label: 'suite', expect: 'fail', argv: ['false'] }) as { id: string; log: string };
  save(w.dir, lease.log, 'red');
  const row = await w.tools.call(w.worker, '/step/run', { phase: 'end', id: lease.id, exit: 1 }) as unknown as { version?: string; passed?: boolean; heads: Record<string, { head: string }> };
  assert.deepEqual([row.version, row.passed, row.heads.r.head], [`r=${w.base}`, true, w.base]);
  await w.tools.call(w.worker, '/step/handoff', { status: 'done', body: 'ok' });
  await assert.rejects(
    w.tools.call({ kind: 'butler', wi: w.wi }, '/run/decide', { wi: w.wi, action: 'done', why: 'try', expect: w.guard.get(w.wi) }),
    /verdict 是 hold，不算通过/,
  );
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'judge' });
  await w.tools.call(w.worker, '/step/handoff', { status: 'done', body: '---\nverdict: ship\n---\nready' });
  const done = await w.tools.call({ kind: 'butler', wi: w.wi }, '/run/decide', { wi: w.wi, action: 'done', why: 'ok', expect: w.guard.get(w.wi) }) as { run: { status: string } };
  assert.equal(done.run.status, 'done');
});

test('an item only skipped steps owe is not asked for', async t => {
  const w = await claimed(t, [{ handoff: 'verdict' }, { file: 'artifacts/report.md' }], { step: { prove: { skip: true } } });
  await w.refused(['- 缺 handoff:verdict：步骤 judge 没有交接', wrapped]);
  await w.start('judge'); await w.hand('---\nverdict: merge\n---\nok');
  await w.closed(['- 有 handoff:verdict', wrapped]);
});

test('an empty batch closes with its conclusion file', async t => {
  const w = await claimed(t, [{ file: 'artifacts/report.md' }]);
  save(w.dir, 'artifacts/report.md', '{"empty":true}');
  await w.closed(['- 有 file:artifacts/report.md', wrapped]);
});

test('the merged head was proven on this ticket; repositories that did not merge do not matter', async t => {
  const w = await claimed(t);
  await w.tool('publish', [{ name: 'r', head: OLD, status: 'published' }]);
  await w.tool('merge', [{ name: 'r', head: w.head(), status: 'merged', commit: 'c1' }, { name: 'late', head: OLD, status: 'base-moved' },
    { name: 'held', head: OLD, status: 'waiting' }]);
  const missing = [`- 缺 merge:r：合入的提交 ${w.head().slice(0, 7)} 没有验证过`];
  await w.refused([...missing, wrapped]);
  await w.start('prove'); w.ran({ exit: 1 }); await w.hand('red', 'fail');
  await w.refused([...missing, wrapped]);
  await w.round('prove', {});
  w.change();
  await w.closed([wrapped, '- 有 merge:r']);
});

test('a done handoff at the merged head is proof, and a publish-only run needs none', async t => {
  const merged = await claimed(t);
  await merged.round('judge');
  await merged.tool('merge', [{ name: 'r', head: merged.head(), status: 'merged', commit: 'c1' }]);
  await merged.closed([wrapped, '- 有 merge:r']);
  const published = await claimed(t);
  await published.tool('publish', [{ name: 'r', head: published.head(), status: 'published' }]);
  await published.closed([wrapped]);
});

test('a step mail wakes while the plan is worked out still refuses', async t => {
  const w = await claimed(t, [{ evidence: 'plan-light' }]);
  const ledger = w.guard.ledger.bind(w.guard);
  w.guard.ledger = wi => { w.guard.ledger = ledger; setImmediate(() => w.guard.setWoken(w.wi, 'judge', { session: 'peer' })); return ledger(wi); };
  await assert.rejects(w.close(), { code: 'DAEMON-409', detail: ['完成检查没过，缺 1 项', '- 缺 idle：步骤 judge 还醒着', '- 有 evidence:plan-light：当前计划里没有要跑的命令', wrapped].join('\n') });
  assert.equal(w.guard.get(w.wi).status, 'active');
});

test('work in progress refuses, whoever asks', async t => {
  const w = await claimed(t);
  w.options.mailbox!.ownerMessage = async () => ({ ref: { wi: w.wi } });
  await w.guard.setWoken(w.wi, 'judge', { session: 'peer' });
  await w.refused(['- 缺 idle：步骤 judge 还醒着', wrapped]);
  await w.refused(['- 缺 idle：步骤 judge 还醒着', wrapped], { perOwner: 'm1' });
  await w.start('prove');
  await w.refused(['- 缺 idle：步骤 prove 还在运行；步骤 judge 还醒着', wrapped]);
  await w.hand();
  await w.guard.stopAll(w.wi);
  await w.guard.apply(w.wi, { kind: 'tool.started', tool: 'publish' });
  await w.refused(['- 缺 idle：工具 publish 还在运行', wrapped]);
});

test('an unreachable AIHub asks to try again instead of naming a missing wrap report', async t => {
  const w = await claimed(t, [{ file: 'artifacts/report.md' }]);
  const seq = w.guard.get(w.wi).seq;
  w.options.workItem = async () => { throw new Error('connect ECONNREFUSED'); };
  await assert.rejects(w.close(), { code: 'DAEMON-503', detail: '连不上 AIHub，稍后重试' });
  assert.equal(w.guard.get(w.wi).seq, seq);
});

test('a status change during the check still refuses the stale decision', async t => {
  const w = await claimed(t);
  w.options.workItem = async () => {
    await w.guard.apply(w.wi, { kind: 'decision', action: 'next', target: 'build', why: 'go' }, w.guard.get(w.wi));
    return w.item;
  };
  await assert.rejects(w.close(), /Stale step@round/);
  assert.equal(w.guard.get(w.wi).status, 'active');
});

test('an owner reply on this ticket lets the lane items and an unproven merge through, and the reason names them', async t => {
  const w = await claimed(t, [{ handoff: 'verdict' }, { file: 'artifacts/report.md' }]);
  const mail: Record<string, { ref?: { wi: string }; workItem?: string }> = { mine: { ref: { wi: w.wi } }, other: { ref: { wi: 'W2' } } };
  w.options.mailbox!.ownerMessage = async (scope, id) => {
    assert.deepEqual(scope, { hub: 'test', project: 'p' });
    return mail[id];
  };
  save(w.dir, 'artifacts/report.md', 'verified');
  await w.tool('merge', [{ name: 'r', head: OLD, status: 'merged', commit: 'c1' }]);
  const seq = w.guard.get(w.wi).seq;
  for (const perOwner of ['other', 'nobody']) {
    await assert.rejects(w.close({ perOwner }), { code: 'DAEMON-400', detail: `不能放行：${perOwner} 不是用户对这张工单的正式答复` });
  }
  const report = w.item.attrs;
  w.item.attrs = {};
  await w.refused(['- 缺 wrap_report：还没登记收尾，先执行 pf run wrap', '- 有 file:artifacts/report.md'], { perOwner: 'mine' });
  assert.equal(w.guard.get(w.wi).seq, seq);
  w.item.attrs = report;
  await w.closed(['- 有 file:artifacts/report.md', wrapped], { perOwner: 'mine' });
  const { change } = w.guard.ledger(w.wi).at(-1)!;
  assert.ok(change.kind === 'decision');
  assert.deepEqual([change.why, change.perOwner], ['交付完成（用户放行：handoff:verdict、merge:r）', 'mine']);
});

async function ownerWorld(t: TestContext) {
  const w = await claimed(t, [{ file: 'artifacts/report.md' }]);
  const written: unknown[] = [];
  w.item.attrs = {};
  w.options.wrapping = async () => { written.push(['wrapping', w.guard.get(w.wi).status]); };
  w.options.attrs = async (_, patch) => { written.push([(patch.wrap_report as { summary: string }).summary, w.guard.get(w.wi).status]); };
  const add = async (_: string, { title }: { title: string }) => {
    written.push([title, w.guard.get(w.wi).status]);
    return { followup: { id: title, state: 'claimed', occurrences: 1 } };
  };
  w.options.followups = { followups: async () => ({ followups: [] }), stepAddFollowup: add,
    searchMemories: async () => JSON.stringify({ items: [] }) } as never;
  save(w.dir, 'artifacts/wrap/wrap.json', JSON.stringify({ followups: [{ title: 'left over', area: 'docs' }] }));
  return { ...w, written };
}

test('the owner wrap registers first and closes after, without the check, with or without a wrap summary', async t => {
  for (const summary of ['closed by hand', '']) {
    const w = await ownerWorld(t);
    if (summary) save(w.dir, 'artifacts/wrap.md', summary);
    await w.tools.ownerWrap(w.wi);
    assert.deepEqual(w.written, [['wrapping', 'active'], ['left over', 'active'], [summary || '用户直接关工单，没有写收尾摘要。', 'active']]);
    assert.equal(w.guard.get(w.wi).status, 'done');
    const { change } = w.guard.ledger(w.wi).at(-1)!;
    assert.ok(change.kind === 'decision');
    assert.equal(change.why, '用户 wrap，未检查');
  }
});

test('only the owner wrap does without a summary: the ticket butler still owes one', async t => {
  const w = await ownerWorld(t);
  await assert.rejects(w.tools.call({ kind: 'butler', wi: w.wi }, '/run/wrap', { wi: w.wi }), /Expected wrap summary/);
  assert.deepEqual(w.written, []);
});

test('an owner wrap whose registration fails leaves the run open, and the next one closes it', async t => {
  const w = await ownerWorld(t);
  const { attrs } = w.options;
  w.options.attrs = async () => { throw new Error('connection reset'); };
  await assert.rejects(w.tools.ownerWrap(w.wi), /connection reset/);
  assert.equal(w.guard.get(w.wi).status, 'active');
  w.options.attrs = attrs;
  await w.tools.ownerWrap(w.wi);
  assert.equal(w.guard.get(w.wi).status, 'done');
});

test('an owner wrap of a parked or failed run is refused before anything is written', async t => {
  for (const [action, detail] of [['park', '工单停着等你，先答复它再关'], ['fail', '工单已失败，不能关成完成']] as const) {
    const w = await ownerWorld(t);
    await w.guard.apply(w.wi, { kind: 'decision', action, why: 'stopped' }, w.guard.get(w.wi));
    const { seq } = w.guard.get(w.wi);
    await assert.rejects(w.tools.ownerWrap(w.wi), { code: 'DAEMON-409', detail });
    assert.deepEqual([w.written, w.guard.get(w.wi).seq], [[], seq]);
  }
});

test('an owner wrap stops the steps still awake and closes; a step or tool of the run itself still refuses it', async t => {
  const w = await ownerWorld(t);
  await w.guard.setWoken(w.wi, 'judge', { session: 'peer' });
  await w.start('build');
  await assert.rejects(w.tools.ownerWrap(w.wi), /Cannot wrap while a step or tool is running/);
  assert.equal(w.guard.members(w.wi).woken.judge?.live, true);
  await w.hand();
  await w.tools.ownerWrap(w.wi);
  assert.equal(w.guard.get(w.wi).status, 'done');
  assert.ok(!w.guard.members(w.wi).woken.judge?.live);
});

test('an owner wrap of a ticket back in draft points at the cancel: no answer reaches it', async t => {
  const w = await ownerWorld(t);
  await w.guard.apply(w.wi, { kind: 'decision', action: 'park', why: 'replan: new goal', target: 'build' }, w.guard.get(w.wi));
  await assert.rejects(w.tools.ownerWrap(w.wi), { code: 'DAEMON-409', detail: '工单已退回草稿，不能关成完成；不做了就取消它' });
  assert.deepEqual(w.written, []);
});

test('a missing repository refuses done while show and check still skip cleaned clones', async t => {
  const w = await claimed(t, [{ evidence: 'plan-light' }]);
  w.change();
  await w.round('prove', { label: 'plan-light', argv: FULL, sha: OLD });
  rmSync(w.repo, { recursive: true, force: true });
  await assert.rejects(w.close());
  const shown = await w.tools.call(w.owner, '/run/show', { wi: w.wi }) as { heads: Record<string, unknown> };
  assert.deepEqual(shown.heads, {});
  await w.tools.call(w.owner, '/run/check', { wi: w.wi, step: 'prove' });
});
