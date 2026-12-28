import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, appendFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { world, save, commit, git } from './world.ts';
import { heads, runTools, type Evidence } from '@polyforge/execution';

const header: import('@polyforge/contract').LaneHeader = { format: 1, summary: 'Limits', lane: 'custom', steps: [{ id: 'work', run: 'session', brief: 'step.md', hub: { verbs: ['get', 'attrs', 'batch'], attrs: ['result'] } }] };

test('claim retry after a lost pin acknowledgement uses the first frozen scene and settings', async t => {
  const w = world(t, header);
  let attempt = 0;
  w.options.pin = async () => { if (!attempt++) throw new Error('offline'); };
  await assert.rejects(w.start(), /offline/);
  w.settings.step.work.params.x = 'changed';
  const run = await w.start();
  assert.deepEqual(run.settings, { step: { work: { params: { x: 'project' } } } });
  assert.equal(w.calls.filter(c => c.startsWith('claim')).length, 1);
});

test('show bounds the whole response and preserves the decision cursor', async t => {
  const w = world(t, header, { questions: async () => ['x'.repeat(10000)] });
  await w.start();
  const show = await w.tools.call(w.owner, '/run/show', { wi: w.wi });
  assert.ok(JSON.stringify(show).length <= 4000);
  assert.equal(show.round, 0);
  await assert.rejects(w.tools.call(w.owner, '/run/evidence', { wi: '../no' }));
});

test('show gives up the evidence before an open question', async t => {
  const question = 'q'.repeat(600);
  const w = world(t, header, { questions: async () => [question] });
  await w.start();
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work' });
  for (let i = 0; i < 10; i++) {
    const lease = await w.tools.call(w.worker, '/step/run', { phase: 'begin', argv: ['true'], label: `check-${i}-${'l'.repeat(400)}` }) as { id: string };
    await w.tools.call(w.worker, '/step/run', { phase: 'end', id: lease.id, exit: 0 });
  }
  const show = await w.tools.call(w.owner, '/run/show', { wi: w.wi });
  assert.ok(JSON.stringify(show).length <= 4000);
  assert.deepEqual(show.questions, [question]);
});

test('step services inherit the project and dispatch; the granted writes are narrowed in the hub layer', async t => {
  const w = world(t, header, { stepServices: { async call(scope, verb) { return verb.startsWith('hub.') ? scope.step : scope.project; } } });
  await w.start();
  await w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work' });
  const call = (verb: string, args = {}) => w.tools.stepCall(w.worker, { verb, args });
  assert.equal(await call('recall'), 'p');
  assert.equal(await call('hub.attrs', { name: 'result' }), 'work');
  await assert.rejects(call('hub.get', { project: 'other' }), /Forbidden/);
  await w.tools.call(w.owner, '/run/stop', { wi: w.wi });
  await assert.rejects(call('recall'), /Forbidden/);
});

test('a torn suffix cannot corrupt a later evidence record and stopped sessions release heavy slots', async t => {
  const w = world(t, header);
  const { owner, tools, wi, worker, guard, dir } = w;
  await w.start();
  await tools.call(owner, '/agent/start', { role: 'step', wi, step: 'work' });
  const log = join(dir, 'evidence.jsonl');
  appendFileSync(log, '{"id":"incomplete');
  const lease = await tools.call(worker, '/step/run', { phase: 'begin', argv: ['true'], heavy: true });
  await tools.call(worker, '/step/run', { phase: 'end', id: lease.id, exit: 0 });
  assert.equal((await tools.call(owner, '/run/evidence', { wi })).length, 1);
  assert.equal(readFileSync(log, 'utf8').includes('incomplete'), false);
  await tools.call(worker, '/step/run', { phase: 'begin', argv: ['true'], heavy: true });
  await tools.call(owner, '/run/stop', { wi });
  await guard.slots.acquire('heavy', 'test', AbortSignal.timeout(1000));
  guard.slots.release('heavy', 'test');
});

test('a dispatch failure revokes the issued step and permits another attempt', async t => {
  const w = world(t, header);
  await w.start();
  w.options.sessions!.deliver = async () => { throw new Error('delivery'); };
  await assert.rejects(w.tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work' }), /delivery/);
  assert.ok(w.calls.includes('revoke'));
  assert.equal(w.guard.get(w.wi).awaiting, 'butler');
});

test('adoption restores committed work and an uncommitted work tree without advancing HEAD', async t => {
  const w = world(t, header);
  save(w.remote, 'extra', 'saved'); const head = commit(w.remote);
  save(w.remote, 'extra', 'wip'); const wip = commit(w.remote);
  const original = w.options.claim!;
  w.options.claim = async wi => {
    const claim = await original(wi);
    return { ...claim, repos: claim.repos.map(r => ({ ...r, adopt: head, wip })) };
  };
  await w.start();
  assert.equal(git(w.repo, 'rev-parse', 'HEAD'), head);
  assert.equal(readFileSync(join(w.repo, 'extra'), 'utf8'), 'wip');
  assert.equal(git(w.repo, 'diff', '--cached'), '');
});

test('recovery can consume the same session service without closing a newer dispatch', async t => {
  const w = world(t, header);
  await w.start();
  const tools = runTools(w.options);
  await tools.call(w.owner, '/agent/start', { role: 'step', wi: w.wi, step: 'work' });
  await tools.ended('other');
  assert.equal(w.guard.get(w.wi).session, 's');
  await tools.ended('s');
});

test('step evidence in a ticket linked worktree records that worktree head and cleanliness', async t => {
  const w = world(t, header);
  const { owner, tools, wi, worker, repo, dir, base } = w;
  await w.start();
  await tools.call(owner, '/agent/start', { role: 'step', wi, step: 'work' });
  const wt = join(dir, 'worktrees/unit');
  mkdirSync(join(dir, 'worktrees'), { recursive: true });
  git(repo, 'worktree', 'add', '-q', '-b', 'unit', wt, 'HEAD');
  save(wt, 'unit.txt', 'unit\n');
  const unitHead = commit(wt, 'unit work');
  const run = async (cwd?: string, more: Record<string, unknown> = {}): Promise<Evidence> => {
    const lease = await tools.call(worker, '/step/run', { phase: 'begin', argv: ['true'], cwd, ...more }) as { id: string };
    return await tools.call(worker, '/step/run', { phase: 'end', id: lease.id, exit: 0 }) as Evidence;
  };
  const recorded = await run(wt);
  assert.notEqual(unitHead, base);
  assert.equal(recorded.heads.r.head, unitHead);
  assert.equal(recorded.heads.r.clean, true);
  const found = await tools.call(owner, '/run/evidence', { wi, head: unitHead });
  assert.deepEqual(found.map(e => e.id), [recorded.id]);

  save(wt, 'dirty.txt', 'dirty\n');
  const dirty = await run(wt);
  assert.equal(dirty.heads.r.head, unitHead);
  assert.equal(dirty.heads.r.clean, false);

  const otherRepo = join(w.root, 'other-repo');
  const other = join(w.root, 'other-wt');
  mkdirSync(otherRepo);
  git(otherRepo, 'init', '-q');
  git(otherRepo, 'config', 'user.name', 'Test');
  git(otherRepo, 'config', 'user.email', 'test@example.invalid');
  save(otherRepo, 'x', 'x\n');
  git(otherRepo, 'add', '.');
  git(otherRepo, 'commit', '-qm', 'other');
  git(otherRepo, 'worktree', 'add', '-q', '-b', 'other', other, 'HEAD');
  const mainHead = git(repo, 'rev-parse', 'HEAD');
  for (const cwd of [repo, dir, other]) {
    const e = await run(cwd);
    assert.equal(e.heads.r.head, mainHead);
    assert.equal(e.heads.r.clean, true);
  }
  const forced = await run(wt, { repo: 'r' });
  assert.equal(forced.heads.r.head, mainHead);
  assert.equal(forced.heads.r.clean, true);
});

test('heads reads a linked worktree entered through a symlinked ticket directory', async t => {
  const w = world(t, header);
  const real = join(w.root, 'ticket-real');
  const repo = join(real, 'repos/r');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  save(repo, 'one', 'main\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'main');
  const mainHead = git(repo, 'rev-parse', 'HEAD');
  const wt = join(real, 'worktrees/unit');
  mkdirSync(join(real, 'worktrees'), { recursive: true });
  git(repo, 'worktree', 'add', '-q', '-b', 'unit', wt, 'HEAD');
  save(wt, 'unit', 'unit\n');
  const unitHead = commit(wt, 'unit');
  const link = join(w.root, 'ticket-link');
  symlinkSync(real, link, 'dir');
  const run = { lane: { repos: [{ name: 'r', dir: join(link, 'repos/r'), branch: 'task', target: 'main', base: mainHead }] } } as unknown as Parameters<typeof heads>[0];
  assert.deepEqual(await heads(run, join(link, 'worktrees/unit')), { r: { head: unitHead, clean: true } });
  assert.deepEqual(await heads(run, join(link, 'repos/r')), { r: { head: mainHead, clean: true } });
});
