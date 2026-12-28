import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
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
    async record() {}, async clean() {}, async mark() {},
  };
  return { service, merges: () => merges, titles };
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
  const f = forge(), w = world(t, header, { forge: f.service });
  const { tools, repo, remote, owner, wi } = w;
  await w.start();
  save(repo, 'new', 'a'); const head = commit(repo);
  await tools.call(owner, '/run/sync', { wi });
  await tools.call(owner, '/run/publish', { wi });
  await tools.call(owner, '/run/publish', { wi });
  await assert.rejects(tools.call(owner, '/run/merge', { wi, heads: { r: w.base } }), /head/);
  await tools.call(owner, '/run/sync', { wi });
  save(remote, 'external', 'change'); commit(remote);
  assert.equal((await tools.call(owner, '/run/merge', { wi, heads: { r: head } })).status, 'base-moved');
  await tools.call(owner, '/run/sync', { wi });
  await tools.call(owner, '/run/publish', { wi });
  const current = git(repo, 'rev-parse', 'HEAD');
  for (let i = 0; i < 2; i++) assert.equal((await tools.call(owner, '/run/merge', { wi, heads: { r: current } })).status, 'merged');
  assert.equal(f.merges(), 1);
  git(repo, 'switch', '--detach', w.base);
  await assert.rejects(tools.call(owner, '/run/publish', { wi }), /fast.forward|branch/);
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
  const refused = async (what: string) => {
    await assert.rejects(tools.call(owner, '/run/merge', { wi }), /Verified head required/, what);
    assert.equal(f.merges(), 0);
    // A failed merge gives the lock back.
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
  const said = (status: string) => appendFileSync(join(dir, 'handoffs.jsonl'), JSON.stringify({ step: 'align', status, heads: { r: { head, clean: true } }, header: {}, body: 'b' }) + '\n');
  said('fail');
  await assert.rejects(tools.call(owner, '/run/merge', { wi }), /Verified head required/);
  await tools.call(owner, '/run/sync', { wi });
  said('done'); said('ask');
  assert.equal((await tools.call(owner, '/run/merge', { wi })).status, 'merged');
});
