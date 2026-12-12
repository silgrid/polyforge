// A step's commits: the author is the git identity the station HOME's config gives for the task repo's remote (the
// rules 设置 › 主机 › Git 与 GitHub writes), never an identity the station's own environment carries, and the step is
// told the signature line naming the model it runs on (PF_COMMIT_TRAILER), which the shared facts check requires.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { commitTrailer } from '../../src/runtime/proc/index.ts';
import { PiSpawner } from '../../src/runtime/spawn/index.ts';
import type { Params } from '../../src/spawn/index.ts';
import { tempDir, tokenOpts } from './helpers.ts';

const T = { timeout: 30_000 };

test('commitTrailer: the model without its provider, the harness, the fixed address', T, () => {
  assert.equal(commitTrailer('polyforge-4d6e27dc/glm-5.3', 'pi'), 'Co-Authored-By: glm-5.3 via pi <noreply@polyforge.invalid>');
  assert.equal(commitTrailer('claude-opus-4-5', 'claude'), 'Co-Authored-By: claude-opus-4-5 via claude <noreply@polyforge.invalid>');
  assert.equal(commitTrailer('', ''), 'Co-Authored-By: default model via pi <noreply@polyforge.invalid>');
});

test('pi step: PF_COMMIT_TRAILER names the dispatched candidate; a derivation that is no named step carries none', T, async () => {
  const sp = new PiSpawner({ piBin: '/nonexistent-pi' }, tokenOpts());
  const p: Params = { workItemID: 'wi_c', capsuleDir: '/data/caps/wi_c', stepID: 'build', spawnN: 2, model: 'prov-x/glm-5.3' };
  const cmd = await sp.buildCmd(p, 'pfst_x');
  assert.equal(cmd.env['PF_COMMIT_TRAILER'], 'Co-Authored-By: glm-5.3 via pi <noreply@polyforge.invalid>');
  const bare = await sp.buildCmd({ workItemID: 'wi_c', capsuleDir: '/data/caps/wi_c' }, 'pfst_x');
  assert.equal('PF_COMMIT_TRAILER' in bare.env, false);
});

test('a step commit takes the identity the HOME config gives for the remote, not the station environment\'s', T, async (t) => {
  const home = await tempDir(t, 'ct-home-');
  const repo = join(await tempDir(t, 'ct-repo-'), 'repos', 'demo');
  await mkdir(repo, { recursive: true });
  await writeFile(join(home, 'id-team.gitconfig'), '[user]\n\tname = Team Bot\n\temail = team-bot@example.invalid\n');
  await writeFile(join(home, '.gitconfig'),
    '[user]\n\tname = Host Default\n\temail = host@example.invalid\n' +
    `[includeIf "hasconfig:remote.*.url:https://git.example.invalid/team/**"]\n\tpath = ${join(home, 'id-team.gitconfig')}\n`);
  const git = (env: Record<string, string>, ...args: string[]) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' });
  const setupEnv = { PATH: process.env['PATH'] ?? '', HOME: home, GIT_CONFIG_NOSYSTEM: '1' };
  git(setupEnv, 'init', '-q', '-b', 'main');
  git(setupEnv, 'remote', 'add', 'origin', 'https://git.example.invalid/team/demo.git');

  // the station's own environment may carry an identity (the WIP lane's, a test harness's): it never reaches a step
  const base = {
    PATH: process.env['PATH'] ?? '', HOME: home, GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'polyforge-daemon', GIT_AUTHOR_EMAIL: 'polyforge-daemon@localhost',
    GIT_COMMITTER_NAME: 'polyforge-daemon', GIT_COMMITTER_EMAIL: 'polyforge-daemon@localhost',
  };
  const sp = new PiSpawner({ piBin: '/nonexistent-pi', baseEnv: () => base }, tokenOpts());
  const cmd = await sp.buildCmd({ workItemID: 'wi_c', capsuleDir: repo, stepID: 'build', spawnN: 1, model: 'p/glm-5.3' }, 'pfst_x');
  const env = { ...cmd.env, GIT_CONFIG_NOSYSTEM: '1' };
  await writeFile(join(repo, 'a.txt'), 'a\n');
  git(env, 'add', 'a.txt');
  git(env, 'commit', '-q', '-m', 'add a', '-m', cmd.env['PF_COMMIT_TRAILER']!);
  assert.equal(git(env, 'log', '-1', '--format=%an <%ae>|%cn <%ce>').trim(), 'Team Bot <team-bot@example.invalid>|Team Bot <team-bot@example.invalid>');
  assert.equal(git(env, 'log', '-1', '--format=%(trailers:key=Co-Authored-By,valueonly)').trim(), 'glm-5.3 via pi <noreply@polyforge.invalid>');
});
