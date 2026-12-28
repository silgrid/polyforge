import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pullRequests } from '@polyforge/execution';
import { commit, git, save } from './world.ts';

const required = (...names: string[]) => JSON.stringify([{ type: 'required_status_checks', parameters: { required_status_checks: names.map(context => ({ context })) } }]);
const rows = (...items: [string, string, string][]) => JSON.stringify(items.map(([name, state, bucket]) => ({ name, state, bucket })));
function fixture(o: { rules?: string; rulesError?: unknown; checks?: () => string | Promise<string>; now?: () => number; wait?: (ms: number, signal?: AbortSignal) => Promise<void> } = {}) {
  const calls: string[][] = [];
  let pr: Record<string, unknown> | undefined, merged = 0, target = 'base\trefs/heads/main';
  const forge = pullRequests({
    async run(_, _cmd, args) {
      calls.push(args);
      if (args[0] === 'api') { if (o.rulesError) throw o.rulesError; return o.rules ?? '[]'; }
      if (args[0] === 'ls-remote') return args.at(-1) === 'refs/heads/main' ? target : pr ? 'abc\trefs/heads/work' : '';
      if (args[1] === 'list') return JSON.stringify(pr ? [pr] : []);
      if (args[1] === 'checks') return o.checks ? await o.checks() : '[]';
      if (args[1] === 'create') { pr = { number: 1, url: 'pr', state: 'OPEN', headRefOid: 'abc' }; return 'pr'; }
      if (args[1] === 'merge') { merged++; Object.assign(pr!, { state: 'MERGED', mergeCommit: { oid: 'merged' } }); }
      return '';
    }, async record() {}, now: o.now, wait: o.wait,
  });
  const input = { wi: 'ticket', title: 'proj#7: fix login', head: 'abc', base: 'base', repo: { name: 'repo', dir: 'repo', branch: 'work', target: 'main', base: 'base' } };
  return { forge, input, calls, merges: () => merged, open: () => { pr = { number: 1, url: 'pr', state: 'OPEN', headRefOid: 'abc' }; }, target: (value: string) => { target = value; }, has: (...args: string[]) => calls.some(c => args.every(arg => c.includes(arg))) };
}
const exited = (code: number, stdout: string) => Object.assign(new Error('gh failed'), { code, stdout });

test('forge updates the same PR on replay and supplies the verified head on merge', async () => {
  const f = fixture(), { forge, input, calls } = f;
  assert.equal(await forge.publish(input), 'pr');
  assert.deepEqual(calls.find(c => c[1] === 'create')?.slice(-4), ['--title', input.title, '--body', input.wi]);
  assert.equal(await forge.publish(input), 'pr');
  assert.equal(calls.filter(c => c[1] === 'create').length, 1);
  assert.equal(calls.filter(c => c[0] === 'push').length, 1);
  assert.ok(!calls.flat().includes('--force'));
  assert.deepEqual(await forge.merge(input), { commit: 'merged' });
  assert.deepEqual(calls.find(c => c[1] === 'merge')?.slice(-2), ['--match-head-commit', 'abc']);
  assert.equal((await forge.inspect(input)).merged, 'merged');
  await forge.clean(input);
  assert.ok(calls.at(-1)?.includes('--delete'));
});

test('merge waits for a pending required check and merges once after it passes, reporting other checks', async () => {
  let polls = 0, clock = 0;
  const waits: number[] = [];
  const f = fixture({
    rules: required('ticket-ref'),
    checks: () => {
      polls++;
      return polls === 1 ? (() => { throw exited(8, rows(['ticket-ref', 'PENDING', 'pending'], ['extra', 'FAILURE', 'fail'])); })()
        : rows(['ticket-ref', 'SUCCESS', 'pass'], ['extra', 'FAILURE', 'fail']);
    },
    now: () => clock, wait: async (ms: number) => { waits.push(ms); clock += ms; },
  });
  f.open();
  assert.deepEqual(await f.forge.merge(f.input), { commit: 'merged', checks: [{ name: 'ticket-ref', state: 'SUCCESS' }, { name: 'extra', state: 'FAILURE' }] });
  assert.equal(f.merges(), 1);
  assert.deepEqual(waits, [5000]);
  assert.equal(polls, 2);
});

test('merge rejects a failed required check naming it and does not merge', async () => {
  const f = fixture({ rules: required('ticket-ref', 'gate-verify'), checks: () => { throw exited(1, rows(['ticket-ref', 'SUCCESS', 'pass'], ['gate-verify', 'FAILURE', 'fail'])); } });
  f.open();
  await assert.rejects(f.forge.merge(f.input), /Required checks failed: gate-verify/);
  assert.equal(f.merges(), 0);
});

test('merge timeout names the pending check and stays within the 90 second budget', async () => {
  let clock = 0;
  const waits: number[] = [];
  const f = fixture({ rules: required('ticket-ref'), checks: () => rows(['ticket-ref', 'PENDING', 'pending']), now: () => clock, wait: async (ms: number) => { waits.push(ms); clock += ms; } });
  f.open();
  await assert.rejects(f.forge.merge(f.input), /Timed out waiting for required checks: ticket-ref/);
  assert.equal(f.merges(), 0);
  assert.equal(waits.reduce((a, b) => a + b, 0), 90000);
  assert.ok(waits.every(ms => ms > 0));
});

test('merge with no required checks, including forbidden or missing rules, merges directly', async () => {
  for (const o of [{ rules: '[]' }, { rulesError: Object.assign(new Error('gh api failed'), { code: 1, stderr: 'gh: HTTP 404: Not Found' }) }, { rulesError: Object.assign(new Error('forbidden'), { code: 1, stderr: 'gh: HTTP 403: Forbidden' }) }]) {
    const f = fixture(o);
    f.open();
    assert.deepEqual(await f.forge.merge(f.input), { commit: 'merged' });
    assert.equal(f.merges(), 1);
    assert.equal(f.has('checks'), false);
  }
});

test('merge does not wait for non-required checks when required checks already passed', async () => {
  const waits: number[] = [];
  const f = fixture({ rules: required('ticket-ref'), checks: () => rows(['ticket-ref', 'SKIPPED', 'skipping'], ['extra', 'PENDING', 'pending'], ['other', 'FAILURE', 'fail']), now: () => 0, wait: async (ms: number) => { waits.push(ms); } });
  f.open();
  assert.deepEqual(await f.forge.merge(f.input), { commit: 'merged', checks: [{ name: 'ticket-ref', state: 'SKIPPED' }, { name: 'extra', state: 'PENDING' }, { name: 'other', state: 'FAILURE' }] });
  assert.equal(f.merges(), 1);
  assert.deepEqual(waits, []);
});

test('merge waits for a required check missing on the commit and while any duplicate row is pending', async () => {
  for (const later of [[], [['ticket-ref', 'SUCCESS', 'pass'], ['ticket-ref', 'PENDING', 'pending']]]) {
    let polls = 0;
    const f = fixture({ rules: required('ticket-ref'), checks: () => { polls++; return polls === 1 ? rows(...(later as [string, string, string][])) : rows(['ticket-ref', 'SUCCESS', 'pass']); }, now: () => 0, wait: async () => {} });
    f.open();
    assert.deepEqual(await f.forge.merge({ ...f.input, deadline: 60000 }), { commit: 'merged', checks: [{ name: 'ticket-ref', state: 'SUCCESS' }] });
    assert.equal(polls, 2);
    assert.equal(f.merges(), 1);
  }
});

test('merge stops waiting and never merges when the call is aborted', async () => {
  const controller = new AbortController();
  const f = fixture({ rules: required('ticket-ref'), checks: () => rows(['ticket-ref', 'PENDING', 'pending']), now: () => 0, wait: (_ms, signal) => new Promise((_r, reject) => { signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('Aborted')), { once: true }); queueMicrotask(() => controller.abort()); }) });
  f.open();
  await assert.rejects(f.forge.merge(f.input, controller.signal), /abort/i);
  assert.equal(f.merges(), 0);
});

test('merge never merges when the landing lock check fails after waiting', async () => {
  let clock = 0;
  const f = fixture({ rules: required('ticket-ref'), checks: () => rows(['ticket-ref', clock > 0 ? 'SUCCESS' : 'PENDING', clock > 0 ? 'pass' : 'pending']), now: () => clock, wait: async (ms: number) => { clock += ms; } });
  f.open();
  await assert.rejects(f.forge.merge({ ...f.input, recheck: async () => { throw new Error('Landing lock not held'); } }), /Landing lock not held/);
  assert.equal(f.merges(), 0);
});

test('merge reports a moved target after waiting instead of merging', async () => {
  let polls = 0, clock = 0, f: ReturnType<typeof fixture>;
  f = fixture({ rules: required('ticket-ref'), checks: () => rows(['ticket-ref', polls++ ? 'SUCCESS' : 'PENDING', polls > 1 ? 'pass' : 'pending']), now: () => clock, wait: async (ms: number) => { clock += ms; f.target('moved\trefs/heads/main'); } });
  f.open();
  assert.deepEqual(await f.forge.merge(f.input), { commit: null, checks: [{ name: 'ticket-ref', state: 'SUCCESS' }] });
  assert.equal(f.merges(), 0);
});

test('merge paginates branch rules and reads every required check name', async () => {
  const f = fixture({
    rules: JSON.stringify([[{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'ticket-ref' }] } }], [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'other-check' }] } }]]),
    checks: () => rows(['ticket-ref', 'SUCCESS', 'pass'], ['other-check', 'PENDING', 'pending']), now: () => 90000, wait: async () => { throw new Error('unexpected wait'); },
  });
  f.open();
  await assert.rejects(f.forge.merge({ ...f.input, deadline: 90000 }), /Timed out waiting for required checks: other-check/);
  assert.equal(f.merges(), 0);
});

test('a green marker is pushed once per commit, numbered after the highest one of the day', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pf-mark-'));
  t.after(() => rmSync(root, { recursive: true }));
  const origin = join(root, 'origin.git'), dir = join(root, 'work');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'clone', '-q', origin, dir);
  git(dir, 'config', 'user.name', 'Test'); git(dir, 'config', 'user.email', 'test@example.invalid');
  const change = (body: string) => { save(dir, 'one', body); return commit(dir); };
  const tags = () => git(origin, 'for-each-ref', '--format=%(refname:short) %(objecttype) %(objectname)', 'refs/tags').split('\n').filter(Boolean);
  const forge = pullRequests({ async run(repo, _, args) { return git(repo.dir, ...args); }, async record() {}, now: () => Date.UTC(2026, 11, 28, 23, 59) });
  const mark = (sha: string) => forge.mark({ name: 'repo', dir, branch: 'work', target: 'main', base: sha }, sha);

  const first = change('1');
  await mark(first);
  await mark(first);
  assert.deepEqual(tags(), [`green/20261228-1 commit ${first}`]);
  assert.equal(git(dir, 'tag', '--list'), '', 'the clone keeps no marker');

  git(dir, 'push', '-q', 'origin', `${first}:refs/tags/green/20261228-9`, `${first}:refs/tags/green/20261228-10`, `${first}:refs/tags/green/20261227-40`);
  const second = change('2');
  await mark(second);
  assert.ok(tags().includes(`green/20261228-11 commit ${second}`));

  const third = change('3');
  git(dir, 'tag', '-a', '-m', 'verified', 'green/20261125-1', third);
  git(dir, 'push', '-q', 'origin', 'green/20261125-1');
  const before = tags();
  await mark(third);
  assert.deepEqual(tags(), before, 'an annotated marker counts by the commit it names');
});
