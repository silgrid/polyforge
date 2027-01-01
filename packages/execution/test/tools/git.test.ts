import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { commit, git, save, world } from './world.ts';
import type { ToolForge } from '@polyforge/execution';

const header: import('@polyforge/contract').LaneHeader = { format: 1, summary: 'Landing', lane: 'git', steps: [{ id: 'align', run: 'tool:sync', brief: 'step.md' }, { id: 'send', run: 'tool:publish' }, { id: 'land', run: 'tool:merge' }] };
function forge() {
  let published = '', merged = '', merges = 0;
  const titles: string[] = [];
  const service: ToolForge = {
    async inspect() { return { published, merged, head: published }; },
    async publish({ head, title }) { published = head; titles.push(title); return 'pr'; },
    async merge({ head }) { merges++; merged = head; return { commit: head }; },
    async record() {}, async clean() {},
  };
  return { service, merges: () => merges, titles };
}

function proven(w: ReturnType<typeof world>, at: Record<string, string>, row = {}) {
  appendFileSync(join(w.dir, 'evidence.jsonl'), JSON.stringify({ id: 'proof', step: 'align', round: 1, session: 's', argv: ['check'], cwd: w.repo, exit: 0,
    heads: Object.fromEntries(Object.entries(at).map(([name, head]) => [name, { head, clean: true }])), ...row }) + '\n');
}

test('a conflict ends the tool before entering the named session; continuation refuses dropped lines', async t => {
  const w = world(t, header);
  const { tools, repo, remote, owner, worker, wi } = w;
  await w.start();
  save(repo, 'one', 'first\nleft\n'); commit(repo);
  save(remote, 'one', 'first\nright\n'); commit(remote);
  const sync = (cont = false) => tools.call(owner, '/run/sync', { wi, continue: cont });
  assert.equal((await sync()).status, 'conflict');
  assert.equal(w.guard.get(wi).awaiting, 'butler');
  assert.equal((await sync()).status, 'conflict');
  await tools.call(owner, '/agent/start', { role: 'step', wi, step: 'align' });
  await tools.call(worker, '/step/handoff', { status: 'done', body: 'ready' });
  await assert.rejects(sync(true), /marker/);
  save(repo, 'one', 'left\nright\n'); git(repo, 'add', 'one');
  await assert.rejects(sync(true), /dropped/);
  await tools.call(owner, '/agent/start', { role: 'step', wi, step: 'align', resume: true });
  save(repo, 'one', 'first\nleft\nright\n'); git(repo, 'add', 'one');
  await tools.call(worker, '/step/handoff', { status: 'done', body: 'ready' });
  assert.equal((await sync(true)).status, 'merged');
  assert.equal((await sync()).status, 'ff');
});

test('append-only merges both suffixes, regen is returned to the step shell', async t => {
  const w = world(t, header);
  const { repo, remote, tools, wi, owner } = w;
  save(remote, '.polyforge/integrate.conf', 'append_only=one\nregen=two|echo generated > two\n');
  save(remote, 'two', 'x'); commit(remote);
  await w.start();
  for (const [dir, line] of [[repo, 'left'], [remote, 'right']]) {
    save(dir, 'one', 'first\n' + line + '\n'); save(dir, 'two', line); commit(dir);
  }
  const result = await tools.call(owner, '/run/sync', { wi });
  assert.deepEqual(result.repos[0].regen, ['echo generated > two']);
  assert.match(readFileSync(join(repo, 'one'), 'utf8'), /first\n(right\nleft|left\nright)/);
  assert.notEqual(readFileSync(join(repo, 'two'), 'utf8'), 'generated\n');
});

test('publish is fast forward only, merge uses the supplied SHA and retry never lands twice', async t => {
  const patches: Record<string, unknown>[] = [];
  const f = forge(), w = world(t, header, { forge: f.service, attrs: async (_, patch) => { patches.push(patch); } });
  const { tools, repo, remote, owner, wi } = w;
  await w.start();
  save(repo, 'new', 'a'); const head = commit(repo);
  await tools.call(owner, '/run/sync', { wi });
  await tools.call(owner, '/run/publish', { wi });
  await tools.call(owner, '/run/publish', { wi });
  proven(w, { r: head });
  await assert.rejects(tools.call(owner, '/run/merge', { wi, heads: { r: w.base } }), /head/);
  await tools.call(owner, '/run/sync', { wi });
  save(remote, 'external', 'change'); commit(remote);
  assert.equal((await tools.call(owner, '/run/merge', { wi, heads: { r: head } })).status, 'base-moved');
  await tools.call(owner, '/run/sync', { wi });
  await tools.call(owner, '/run/publish', { wi });
  const current = git(repo, 'rev-parse', 'HEAD');
  proven(w, { r: current });
  for (let i = 0; i < 2; i++) assert.equal((await tools.call(owner, '/run/merge', { wi, heads: { r: current } })).status, 'merged');
  assert.equal(f.merges(), 1);
  save(w.dir, 'artifacts/wrap.md', 'landed');
  await tools.call(owner, '/run/wrap', { wi });
  assert.deepEqual(patches[0]?.integration, {
    state: 'landed',
    repos: [{ repo: 'r', head: current, light_verified_head: current, merge_commit: current }],
    merge_commits: { r: [{ sha: current, merge: true }] },
  });
  git(repo, 'switch', '--detach', w.base);
  await assert.rejects(tools.call(owner, '/run/publish', { wi }), /fast.forward|branch/);
});

test('a step the settings skip is not run as a tool either', async t => {
  const f = forge(), w = world(t, header, { forge: f.service });
  Object.assign(w.settings.step, Object.fromEntries(header.steps.map(({ id }) => [id, { skip: true }])));
  await w.start();
  const before = w.guard.ledger(w.wi).length;
  for (const [tool, step] of [['/run/sync', 'align'], ['/run/publish', 'send'], ['/run/merge', 'land']] as const) await assert.rejects(w.tools.call(w.owner, tool, { wi: w.wi, heads: { r: w.base } }), new RegExp(`设置里跳过了步骤 ${step}`));
  assert.equal(w.guard.ledger(w.wi).length, before);
});

test('publish titles a new pull request with the ticket slug and the first goal line', async t => {
  const f = forge(), w = world(t, header, { forge: f.service });
  const claim = w.options.claim!;
  w.options.claim = async wi => ({ ...(await claim(wi)), goal: '修复登录失败\n详细说明' });
  w.options.stepServices = { async prepare() { return { slug: 'proj#7', memory: '' }; } };
  await w.start();
  save(w.repo, 'new', 'a'); commit(w.repo);
  await w.tools.call(w.owner, '/run/sync', { wi: w.wi });
  await w.tools.call(w.owner, '/run/publish', { wi: w.wi });
  assert.deepEqual(f.titles, ['proj#7: 修复登录失败']);
});

test('publish truncates a long goal to 120 code points and falls back to the work item id', async t => {
  const long = forge(), w = world(t, header, { forge: long.service });
  const claim = w.options.claim!;
  w.options.claim = async wi => ({ ...(await claim(wi)), goal: `${'目'.repeat(121)}\nmore` });
  w.options.stepServices = { async prepare() { return { slug: 'proj#8', memory: '' }; } };
  await w.start();
  save(w.repo, 'new', 'a'); commit(w.repo);
  await w.tools.call(w.owner, '/run/sync', { wi: w.wi });
  await w.tools.call(w.owner, '/run/publish', { wi: w.wi });
  assert.deepEqual(long.titles, [`proj#8: ${'目'.repeat(120)}…`]);

  const bare = forge(), v = world(t, header, { forge: bare.service });
  const bareClaim = v.options.claim!;
  v.options.claim = async wi => ({ ...(await bareClaim(wi)), goal: 'first line\nsecond' });
  await v.start();
  save(v.repo, 'new', 'b'); commit(v.repo);
  await v.tools.call(v.owner, '/run/sync', { wi: v.wi });
  await v.tools.call(v.owner, '/run/publish', { wi: v.wi });
  assert.deepEqual(bare.titles, ['W1: first line']);
});

test('a content digest is published, a bare key-shaped value is refused', async t => {
  // Joined at run time: a whole literal here would stop this repository's own publish.
  const hex = 'a1b2c3d4'.repeat(8), key = ['sk', 'ant', 'x'.repeat(24)].join('-');
  const publish = async (...bodies: string[]) => {
    const w = world(t, header, { forge: forge().service });
    await w.start();
    for (const body of bodies) { save(w.repo, 'new', body); commit(w.repo); }
    await w.tools.call(w.owner, '/run/sync', { wi: w.wi });
    return w.tools.call(w.owner, '/run/publish', { wi: w.wi });
  };
  assert.equal((await publish(`hash sha256:${hex}\n`, 'hash gone\n')).status, 'published');
  await assert.rejects(publish(`hash ${hex}\n`), /^Error: Refusing to publish: hex64 pattern$/);
  await assert.rejects(publish(`key ${key}\n`), /^Error: Refusing to publish: anthropic_key pattern$/);
});

test('human mode waits and checks merged contents instead of calling merge', async t => {
  const f = forge(), w = world(t, header, { forge: f.service });
  Object.assign(w.settings.step, { land: { by: 'human' } });
  const { tools, wi, owner, repo } = w;
  await w.start();
  save(repo, 'work', 'done'); const head = commit(repo);
  await tools.call(owner, '/run/sync', { wi });
  await tools.call(owner, '/run/publish', { wi });
  proven(w, { r: head });
  const merge = () => tools.call(owner, '/run/merge', { wi, heads: { r: head } });
  assert.equal((await merge()).status, 'waiting');
  f.service.inspect = async () => ({ merged: w.base, head });
  await assert.rejects(merge(), /contents/);
  f.service.inspect = async () => ({ merged: head, head });
  await assert.rejects(merge(), /contents/);
  git(w.remote, 'fetch', repo, 'task');
  git(w.remote, 'merge', '--no-ff', '-m', 'human landing', 'FETCH_HEAD');
  const landed = git(w.remote, 'rev-parse', 'HEAD');
  f.service.inspect = async () => ({ merged: landed, head });
  assert.equal((await merge()).status, 'merged');
  assert.equal(f.merges(), 0);
});

test('a merge leaves the target branch fetched', async t => {
  const f = forge(), w = world(t, header, { forge: f.service });
  const { tools, wi, owner, repo, remote } = w;
  await w.start();
  save(repo, 'work', 'done'); const head = commit(repo);
  await tools.call(owner, '/run/sync', { wi });
  await tools.call(owner, '/run/publish', { wi });
  f.service.merge = async () => {
    git(remote, 'fetch', '-q', repo, 'task');
    git(remote, 'merge', '-q', '--no-ff', '-m', 'landing', 'FETCH_HEAD');
    return { commit: git(remote, 'rev-parse', 'HEAD') };
  };
  proven(w, { r: head });
  const { status, repos } = await tools.call(owner, '/run/merge', { wi, heads: { r: head } });
  assert.equal(status, 'merged');
  assert.equal(git(repo, 'rev-parse', 'refs/remotes/origin/main'), repos[0].commit);
});

test('merge gives the forge a bounded deadline and abort signal, and never merges when the landing lock is lost after waiting', async t => {
  const f = forge(), w = world(t, header, { forge: f.service });
  await w.start();
  save(w.repo, 'new', 'a'); const head = commit(w.repo);
  await w.tools.call(w.owner, '/run/sync', { wi: w.wi });
  await w.tools.call(w.owner, '/run/publish', { wi: w.wi });
  proven(w, { r: head });
  const before = Date.now(); let seen: { signal?: AbortSignal; deadline?: number } = {};
  f.service.merge = async (input, signal) => {
    seen = { signal, deadline: input.deadline };
    await w.guard.landing.leave(w.wi); await input.recheck?.(); return { commit: input.head };
  };
  await assert.rejects(w.tools.call(w.owner, '/run/merge', { wi: w.wi, heads: { r: head } }, new AbortController().signal), /lock/i);
  assert.ok(seen.signal instanceof AbortSignal);
  assert.ok(seen.deadline! >= before && seen.deadline! <= Date.now() + 90000);
  assert.equal(f.merges(), 0);
});

test('one merge deadline is fixed once for the whole multi-repository loop', async t => {
  const f = forge(), w = world(t, header, { forge: f.service });
  const claim = w.options.claim!;
  w.options.claim = async wi => ({ ...await claim(wi), repos: [{ name: 'r', source: w.remote, target: 'main', branch: 'task' }, { name: 's', source: w.remote, target: 'main', branch: 'task' }] });
  await w.start();
  const second = join(w.dir, 'repos/s'); git(second, 'config', 'user.name', 'Test'); git(second, 'config', 'user.email', 'test@example.invalid');
  save(w.repo, 'new', 'a'); const firstHead = commit(w.repo); save(second, 'other', 'b'); const secondHead = commit(second);
  await w.tools.call(w.owner, '/run/sync', { wi: w.wi });
  const published: Record<string, string> = {}, merged: Record<string, string> = {}, deadlines: (number | undefined)[] = []; let merges = 0;
  f.service.inspect = async ({ repo }) => ({ published: published[repo.name], merged: merged[repo.name], head: published[repo.name] });
  f.service.publish = async ({ repo, head }) => { published[repo.name] = head; return 'pr'; };
  f.service.merge = async input => { merges++; deadlines.push(input.deadline); merged[input.repo.name] = input.head; return { commit: input.head }; };
  await w.tools.call(w.owner, '/run/publish', { wi: w.wi });
  proven(w, { r: firstHead, s: secondHead });
  const before = Date.now(); const result = await w.tools.call(w.owner, '/run/merge', { wi: w.wi, heads: { r: firstHead, s: secondHead } });
  assert.equal(result.status, 'merged'); assert.equal(result.repos.length, 2); assert.equal(merges, 2); assert.equal(deadlines.length, 2);
  assert.equal(deadlines[0], deadlines[1]); assert.ok(deadlines[0]! >= before && deadlines[0]! <= Date.now() + 90000);
});

test('a merge without heads refuses a head whose last evidence is red', async t => {
  const f = forge(), w = world(t, header, { forge: f.service });
  const { tools, repo, owner, wi, dir } = w;
  await w.start();
  save(repo, 'new', 'a'); const head = commit(repo);
  await tools.call(owner, '/run/sync', { wi });
  await tools.call(owner, '/run/publish', { wi });
  const ran = (exit: number) => appendFileSync(join(dir, 'evidence.jsonl'), JSON.stringify({
    id: `e${exit}`, step: 'align', round: 1, session: 's', heads: { r: { head, clean: true } }, argv: ['check'], cwd: repo, exit }) + '\n');
  appendFileSync(join(dir, 'handoffs.jsonl'), JSON.stringify({ step: 'align', status: 'done', heads: { r: { head, clean: true } }, header: {}, body: 'b' }) + '\n');
  const refused = async (what: string) => {
    await assert.rejects(tools.call(owner, '/run/merge', { wi }), /Verified head required/, what);
    assert.equal(f.merges(), 0);
    await tools.call(owner, '/run/sync', { wi });
  };
  ran(1);
  await refused('only a red one');
  ran(0); ran(1);
  await refused('a green one before it');
  ran(0);
  assert.equal((await tools.call(owner, '/run/merge', { wi })).status, 'merged');
  assert.equal(f.merges(), 1);
});

test('without evidence a merge takes the head of the last handoff that ended done', async t => {
  const f = forge(), w = world(t, header, { forge: f.service });
  const { tools, repo, owner, wi, dir } = w;
  await w.start();
  save(repo, 'new', 'a'); const head = commit(repo);
  await tools.call(owner, '/run/sync', { wi });
  await tools.call(owner, '/run/publish', { wi });
  const said = (status: string, at = head) => appendFileSync(join(dir, 'handoffs.jsonl'), JSON.stringify({ step: 'align', status, heads: { r: { head: at, clean: true } }, header: {}, body: 'b' }) + '\n');
  said('done'); said('done', w.base); said('fail');
  await assert.rejects(tools.call(owner, '/run/merge', { wi }), /Verified head required/);
  await tools.call(owner, '/run/sync', { wi });
  said('done'); said('ask');
  assert.equal((await tools.call(owner, '/run/merge', { wi })).status, 'merged');
});

const FAST = ['sh', '-c', 'make fast'], FULL = ['sh', '-c', 'make full'];
const owed = (owe: { evidence: string } | { file: string }, after = false): typeof header => {
  const owing = { id: 'prove', run: 'session' as const, brief: 'prove.md', owes: [owe] };
  return { ...header, done: [owe], steps: after ? [...header.steps, owing] : [owing, ...header.steps] };
};
async function published(t: { after(cleanup: () => void): void }, lane = header, names = ['r']) {
  const landed: Record<string, string> = {}, sent: Record<string, string> = {};
  let merges = 0;
  const service: ToolForge = { ...forge().service,
    async inspect({ repo }) { return { published: sent[repo.name], merged: landed[repo.name], head: sent[repo.name] }; },
    async publish({ repo, head }) { sent[repo.name] = head; return 'pr'; },
    async merge({ repo, head }) { merges++; landed[repo.name] = head; return { commit: head }; },
  };
  const w = world(t, lane, { forge: service });
  const claim = w.options.claim!;
  w.options.claim = async wi => ({ ...await claim(wi), repos: names.map(name => ({ name, source: w.remote, target: 'main', branch: 'task' })) });
  await w.start();
  const heads: Record<string, string> = {};
  const change = (name: string) => {
    const dir = join(w.dir, 'repos', name);
    git(dir, 'config', 'user.name', 'Test'); git(dir, 'config', 'user.email', 'test@example.invalid');
    save(dir, '.polyforge/verify-scope.conf', 'check=quick|fast|make fast\ncheck=all|full|make full\n');
    return heads[name] = commit(dir);
  };
  const ready = async () => {
    await w.tools.call(w.owner, '/run/sync', { wi: w.wi });
    await w.tools.call(w.owner, '/run/publish', { wi: w.wi });
  };
  const merge = (more: object = { heads }) => w.tools.call(w.owner, '/run/merge', { wi: w.wi, ...more });
  async function refused(lines: string[], more?: object) {
    const { seq } = w.guard.get(w.wi), before = merges;
    await assert.rejects(merge(more), { code: 'DAEMON-409',
      detail: [`完成检查没过，缺 ${lines.filter(line => line.startsWith('- 缺 ')).length} 项`, ...lines].join('\n') });
    assert.deepEqual([w.guard.get(w.wi).seq, merges], [seq, before]);
    await w.guard.landing.check(w.wi);
  }
  return { ...w, w, service, landed, heads, change, ready, merge, refused, merges: () => merges };
}
const unproven = (name: string, head: string) => `- 缺 merge:${name}：要合入的提交 ${head.slice(0, 7)} 没有验证过`;

test('naming the right head is not enough: without proof nothing starts, and once proven the same merge lands', async t => {
  const x = await published(t);
  const head = x.change('r');
  await x.ready();
  await x.refused([unproven('r', head)]);
  proven(x.w, { r: x.base });
  proven(x.w, { r: head }, { exit: 1 });
  await x.refused([unproven('r', head)]);
  proven(x.w, { r: head });
  assert.equal((await x.merge()).status, 'merged');
  assert.equal(x.merges(), 1);
});

test('a plan the lane asks for must be complete, green and on this head, whatever else passed there', async t => {
  const x = await published(t, owed({ evidence: 'plan-light' }));
  const head = x.change('r');
  await x.ready();
  const plan = (argv: string[], row = {}, at = head) => proven(x.w, { r: at }, { step: 'prove', label: 'plan-light', argv, ...row });
  const lacks = (why: string) => [`- 缺 evidence:plan-light：${why}`, '- 有 merge:r'];
  plan(FAST, {}, x.base); plan(FULL, {}, x.base);
  proven(x.w, { r: head });
  await x.refused(lacks(`最后一次跑在 ${x.base.slice(0, 7)}，现在是 ${head.slice(0, 7)}`));
  plan(FAST);
  await x.refused(lacks('make full 没跑（仓 r）'));
  await x.refused(lacks('make full 没跑（仓 r）'), {});
  plan(FULL, { id: 'red', exit: 2 });
  proven(x.w, { r: head });
  await x.refused(lacks('make full 没通过（仓 r，退出码 2，证据 red）'));
  plan(FULL);
  assert.equal((await x.merge()).status, 'merged');
});

test('what a step after the merge owes does not hold the merge, nor does a repository without changes', async t => {
  const x = await published(t, owed({ file: 'artifacts/gate.json' }, true), ['r', 's']);
  const head = x.change('r');
  await x.ready();
  proven(x.w, { r: head });
  const { repos } = await x.merge();
  assert.deepEqual(repos.map((r: { status: string }) => r.status), ['merged', 'unchanged']);
});

test('the owner answer on this ticket lets missing items through and the result names them; a wrong head or a lost lock still stops it', async t => {
  const x = await published(t, owed({ file: 'artifacts/report.md' }));
  const mail: Record<string, { ref: { wi: string } }> = { mine: { ref: { wi: x.wi } }, other: { ref: { wi: 'W2' } } };
  x.options.mailbox!.ownerMessage = async (_, id) => mail[id];
  const head = x.change('r');
  await x.ready();
  const { seq } = x.guard.get(x.wi);
  for (const perOwner of ['other', 'nobody']) {
    await assert.rejects(x.merge({ heads: x.heads, perOwner }), { code: 'DAEMON-400', detail: `不能放行：${perOwner} 不是用户对这张工单的正式答复` });
  }
  assert.equal(x.guard.get(x.wi).seq, seq);
  await x.refused(['- 缺 file:artifacts/report.md：没有这个文件', unproven('r', head)]);
  await assert.rejects(x.merge({ heads: { r: x.base }, perOwner: 'mine' }), /Verified head required/);
  await x.ready();
  await x.guard.landing.leave(x.wi);
  await assert.rejects(x.merge({ heads: x.heads, perOwner: 'mine' }), /lock/i);
  assert.equal(x.merges(), 0);
  await x.ready();
  proven(x.w, { r: head }, { exit: 1 });
  await assert.rejects(x.merge({ perOwner: 'mine' }), /^Error: Verified head required for r: pass --heads together with --per-owner$/);
  assert.equal(x.merges(), 0);
  await x.ready();
  const result = await x.merge({ heads: x.heads, perOwner: 'mine' });
  assert.deepEqual([result.status, result.waived], ['merged', ['file:artifacts/report.md', 'merge:r']]);
  const { change } = x.guard.ledger(x.wi).at(-1)!;
  assert.ok(change.kind === 'tool.done');
  assert.deepEqual(change.result, result);
});

test('one unproven repository holds every merge, and what already landed is recorded again without the check', async t => {
  const x = await published(t, owed({ file: 'artifacts/report.md' }), ['r', 's']);
  save(x.dir, 'artifacts/report.md', 'verified');
  const r = x.change('r'), s = x.change('s');
  await x.ready();
  proven(x.w, { r });
  await x.refused([unproven('s', s), '- 有 file:artifacts/report.md', '- 有 merge:r']);
  rmSync(join(x.dir, 'evidence.jsonl'));
  proven(x.w, { s });
  x.landed.r = r;
  assert.equal((await x.merge()).status, 'merged');
  assert.equal(x.merges(), 1);
  rmSync(join(x.dir, 'evidence.jsonl'));
  rmSync(join(x.dir, 'artifacts/report.md'));
  assert.equal((await x.merge()).status, 'merged');
  assert.equal(x.merges(), 1);
});

test('a human merge is not waited for before the check passes, and is recorded without it once made', async t => {
  const x = await published(t);
  Object.assign(x.settings.step, { land: { by: 'human' } });
  await x.guard.apply(x.wi, { kind: 'run.settings', settings: x.settings });
  const head = x.change('r');
  await x.ready();
  await x.refused([unproven('r', head)]);
  proven(x.w, { r: head });
  assert.equal((await x.merge()).status, 'waiting');
  rmSync(join(x.dir, 'evidence.jsonl'));
  git(x.remote, 'fetch', '-q', x.repo, 'task');
  git(x.remote, 'merge', '-q', '--no-ff', '-m', 'human landing', 'FETCH_HEAD');
  x.landed.r = git(x.remote, 'rev-parse', 'HEAD');
  assert.equal((await x.merge()).status, 'merged');
  assert.equal(x.merges(), 0);
});

test('a repository with two manifests and no check configuration stops before merge until the owner waives it', async t => {
  const x = await published(t, owed({ evidence: 'plan-light' }));
  x.options.mailbox!.ownerMessage = async (_, id) => id === 'mine' ? { ref: { wi: x.wi } } : undefined;
  save(x.repo, 'go.mod', 'module example.invalid/r\n');
  save(x.repo, 'package.json', '{}');
  save(x.repo, 'src/a.go', 'package r\n');
  const head = commit(x.repo);
  x.heads.r = head;
  await x.ready();
  proven(x.w, { r: head });
  await x.refused(['- 缺 evidence:plan-light：这个仓库没有检查配置', '- 有 merge:r']);
  assert.equal(x.merges(), 0);
  const result = await x.merge({ heads: x.heads, perOwner: 'mine' });
  assert.deepEqual([result.status, result.waived], ['merged', ['evidence:plan-light']]);
  assert.equal(x.merges(), 1);
});

test('a configured repository with a doc-only change merges directly without checks', async t => {
  const x = await published(t, owed({ evidence: 'plan-light' }));
  save(x.repo, '.gitignore', 'node_modules/\n');
  save(x.repo, 'go.mod', 'module example.invalid/r\n');
  save(x.repo, 'package.json', '{}');
  save(x.repo, '.polyforge/verify-scope.conf', 'stack=npm\nscoped_command=src/*|echo test\n');
  save(x.repo, 'docs/note.md', 'docs\n');
  const head = commit(x.repo);
  save(x.repo, 'node_modules/marker', 'installed');
  x.heads.r = head;
  await x.ready();
  proven(x.w, { r: head });
  const result = await x.merge();
  assert.equal(result.status, 'merged');
  assert.equal(x.merges(), 1);
});

test('in a multi-repository ticket, an unconfigured repository does not hide missing or failing checks in another repository', async t => {
  const x = await published(t, owed({ evidence: 'plan-light' }), ['r', 's']);
  x.options.mailbox!.ownerMessage = async (_, id) => id === 'mine' ? { ref: { wi: x.wi } } : undefined;
  const dirS = join(x.dir, 'repos/s');
  save(x.repo, 'go.mod', 'module example.invalid/r\n');
  save(x.repo, 'package.json', '{}');
  save(x.repo, 'src/a.go', 'package r\n');
  const headR = commit(x.repo);
  save(dirS, '.polyforge/verify-scope.conf', 'stack=none\ncheck=quick|fast|make fast\n');
  const headS = commit(dirS);
  x.heads.r = headR;
  x.heads.s = headS;
  await x.ready();
  proven(x.w, { r: headR, s: headS });
  await x.refused([
    '- 缺 evidence:plan-light：这个仓库没有检查配置（仓 r）；步骤 prove 没有跑过',
    '- 有 merge:r',
    '- 有 merge:s',
  ]);
  proven(x.w, { r: headR, s: headS }, { step: 'prove', label: 'plan-light', cwd: dirS, argv: FAST, id: 'bad-s', exit: 2 });
  await x.refused([
    '- 缺 evidence:plan-light：这个仓库没有检查配置（仓 r）；make fast 没通过（仓 s，退出码 2，证据 bad-s）',
    '- 有 merge:r',
    '- 有 merge:s',
  ]);
  proven(x.w, { r: headR, s: headS }, { step: 'prove', label: 'plan-light', cwd: dirS, argv: FAST, id: 'ok-s', exit: 0 });
  await x.refused([
    '- 缺 evidence:plan-light：这个仓库没有检查配置（仓 r）',
    '- 有 merge:r',
    '- 有 merge:s',
  ]);
  const result = await x.merge({ heads: x.heads, perOwner: 'mine' });
  assert.deepEqual([result.status, result.waived], ['merged', ['evidence:plan-light']]);
  assert.equal(x.merges(), 2);
});
