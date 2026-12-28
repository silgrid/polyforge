// carries: packages/ui/src/host/git-identity-client.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conditionText } from '../src/host/git-identity-client.ts';

test('an include\'s condition as the page shows it', () => {
  assert.equal(conditionText(''), '总是');
  assert.equal(conditionText('hasconfig:remote.*.url:git@github.com:GMISWE/**'), '远程地址 git@github.com:GMISWE/**');
  assert.equal(conditionText('gitdir:~/work/'), 'gitdir:~/work/');
});
