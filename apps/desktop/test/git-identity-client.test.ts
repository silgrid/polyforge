// carries: packages/ui/src/host/git-identity-client.ts, packages/host/src/git-identity.ts
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { conditionText } from '@polyforge/ui/host/git-identity';
import { createGitIdentity } from '@polyforge/host/station';

test('the page reads what the real route answers for the owner sample, field by field', { timeout: 60_000 }, async t => {
  // a real git with a temporary HOME: nothing reads the machine's own ~/.gitconfig
  const home = await mkdtemp(join(tmpdir(), 'pf-git-identity-client-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(join(home, '.gitconfig'), '[user]\n\tname = Owner\n\temail = o@example.com\n'
    + '[includeIf "hasconfig:remote.*.url:https://github.com/GMISWE/**"]\n\tpath = ~/.gitconfig-gmicloud\n[include]\n\tpath = ~/missing\n');
  await writeFile(join(home, '.gitconfig-gmicloud'), '[user]\n\temail = o@gmicloud.example\n');
  const identity = createGitIdentity({ home, env: { PATH: process.env.PATH } });
  const answer = await identity.change({ kind: 'user' }, { verify() {}, body: {
    action: 'add', remote: 'gitlab.example.com/team', email: 't@example.com',
  } }, new AbortController().signal);
  // The page reads the route's answer as it came (the client does not re-decode it).
  const status = JSON.parse(JSON.stringify(answer));
  assert.deepEqual(status.default, { name: 'Owner', email: 'o@example.com' });
  assert.equal(status.rules.length, 1);
  assert.equal(status.rules[0].remote, 'gitlab.example.com/team');
  assert.equal(status.rules[0].email, 't@example.com');
  assert.equal(status.rules[0].name, undefined);
  assert.deepEqual(status.manual, [
    { path: '~/.gitconfig-gmicloud', conditions: ['hasconfig:remote.*.url:https://github.com/GMISWE/**'], email: 'o@gmicloud.example' },
    { path: '~/missing', conditions: [''], unreadable: true },
  ]);
  assert.equal(status.git.state, 'ready');
  assert.equal(status.file, '~/.gitconfig');
  // the managed include files live under the config directory the service was given, named absolutely
  assert.equal(status.managedDir, join(home, '.config/polyforge/git-identity') + '/');
});

test('an include\'s condition as the page shows it', () => {
  assert.equal(conditionText(''), '总是');
  assert.equal(conditionText('hasconfig:remote.*.url:git@github.com:GMISWE/**'), '远程地址 git@github.com:GMISWE/**');
  assert.equal(conditionText('gitdir:~/work/'), 'gitdir:~/work/');
});
