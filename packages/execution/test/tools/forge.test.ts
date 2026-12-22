import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pullRequests } from '@polyforge/execution';

test('forge updates the same PR on replay and supplies the verified head on merge', async () => {
  const calls: string[][] = [];
  let pr: Record<string, unknown> | undefined;
  const forge = pullRequests({
    async run(_, command, args) {
      calls.push([command, ...args]);
      if (args.at(-1) === 'refs/heads/main') return 'base\trefs/heads/main';
      if (args[0] === 'ls-remote') return pr ? 'abc\trefs/heads/work' : '';
      if (args[1] === 'list') return JSON.stringify(pr ? [pr] : []);
      if (args[1] === 'create') {
        pr = { number: 1, url: 'pr', state: 'OPEN', headRefOid: 'abc' };
        return 'pr';
      }
      if (args[1] === 'merge') Object.assign(pr!, { state: 'MERGED', mergeCommit: { oid: 'merged' } });
      return '';
    }, async record() {},
  });
  const input = { wi: 'ticket', title: 'proj#7: fix login', head: 'abc', base: 'base', repo: { name: 'repo', dir: 'repo', branch: 'work', target: 'main', base: 'base' } };
  assert.equal(await forge.publish(input), 'pr');
  assert.deepEqual(calls.find(c => c[2] === 'create')?.slice(-4), ['--title', input.title, '--body', input.wi]);
  assert.equal(await forge.publish(input), 'pr');
  assert.equal(calls.filter(c => c[2] === 'create').length, 1);
  assert.equal(calls.filter(c => c[1] === 'push').length, 1);
  assert.ok(!calls.flat().includes('--force'));
  assert.equal(await forge.merge(input), 'merged');
  assert.deepEqual(calls.find(c => c[2] === 'merge')?.slice(-2), ['--match-head-commit', 'abc']);
  assert.equal((await forge.inspect(input)).merged, 'merged');
  await forge.clean(input);
  assert.ok(calls.at(-1)?.includes('--delete'));
});
