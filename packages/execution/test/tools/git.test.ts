import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { commit, git, save, world } from './world.ts';
import type { ToolForge } from '@polyforge/execution';

const header: import('@polyforge/contract').LaneHeader = { format: 1, summary: 'Landing', lane: 'git', steps: [{ id: 'align', run: 'tool:sync', brief: 'step.md' }, { id: 'send', run: 'tool:publish' }, { id: 'land', run: 'tool:merge' }] };
function forge() {
  let published = '', merged = '', merges = 0;
  const service: ToolForge = {
    async inspect() { return { published, merged, head: published }; },
    async publish({ head }) { published = head; return 'pr'; },
    async merge({ head }) { merges++; merged = head; return head; },
    async record() {}, async clean() {},
  };
  return { service, merges: () => merges };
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
