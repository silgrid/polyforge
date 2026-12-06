// carries: apps/workstation/service/station-preflight.ts
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { stationPreflight } from '../station-preflight.ts';

const update = /^需要更新 Mac 应用\/主机镜像：/;

test('the preflight accepts a HOME strictly inside the state directory and no configuration directory variables', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-station-preflight-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  const outside = join(root, 'outside');
  await mkdir(join(state, 'home'), { recursive: true });
  await mkdir(outside);
  await symlink(join(state, 'home'), join(root, 'home-link'));
  await symlink(outside, join(state, 'escape'));

  assert.equal(stationPreflight(state, {}, join(state, 'home')), undefined);
  // A HOME the image creates later still names a path inside the state directory; a link is followed.
  assert.equal(stationPreflight(state, {}, join(state, 'not-yet')), undefined);
  assert.equal(stationPreflight(state, {}, join(root, 'home-link')), undefined);

  for (const home of [state, outside, join(state, 'escape'), join(state, '..', 'outside'), 'relative/home', '']) {
    const issue = stationPreflight(state, {}, home);
    assert.match(issue ?? '', update, home);
    assert.match(issue ?? '', /HOME（.*）不在主机状态目录 .* 内/, home);
  }

  const one = stationPreflight(state, { PI_CODING_AGENT_DIR: '' }, join(state, 'home'));
  assert.match(one ?? '', update);
  assert.match(one ?? '', /：镜像仍设置了 PI_CODING_AGENT_DIR。$/);
  assert.doesNotMatch(one ?? '', /HOME/);
  const both = stationPreflight(state, { PI_CODING_AGENT_DIR: '/a', CLAUDE_CONFIG_DIR: '/b' }, outside);
  assert.match(both ?? '', update);
  assert.equal(both, `需要更新 Mac 应用/主机镜像：HOME（${outside}）不在主机状态目录 ${state} 内；镜像仍设置了 PI_CODING_AGENT_DIR、CLAUDE_CONFIG_DIR。`);
});

// The host's HOME is /root with <state>/home bound there (polyforge#321): realpath does not cross a bind mount, so the
// alias is accepted for being the same directory (device and inode), never for its path.
test('the preflight accepts a HOME bound to the state directory\'s home elsewhere (the same directory), and nothing else there',
  { timeout: 30_000, skip: process.platform !== 'linux' || process.getuid?.() !== 0 ? 'needs root on Linux (unshare --mount)' : false }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-station-preflight-bind-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    const state = join(root, 'state');
    await mkdir(join(state, 'home'), { recursive: true });
    await mkdir(join(state, 'other'));
    for (const name of ['alias', 'other-alias', 'plain']) await mkdir(join(root, name));
    const probe = join(root, 'probe.ts');
    await writeFile(probe, `import { stationPreflight } from ${JSON.stringify(fileURLToPath(new URL('../station-preflight.ts', import.meta.url)))};
const [state, ...homes] = process.argv.slice(2);
process.stdout.write(JSON.stringify(homes.map(home => stationPreflight(state, {}, home) ?? null)));
`);
    // A private mount namespace: the binds vanish with it, nothing on this machine is mounted.
    const run = spawnSync('unshare', ['--mount', '--propagation', 'private', 'sh', '-ec',
      'mount --bind "$1/home" "$2/alias"; mount --bind "$1/other" "$2/other-alias"; shift 2; exec "$@"', 'sh', state, root,
      process.execPath, '--conditions=source', '--disable-warning=ExperimentalWarning', probe, state,
      join(root, 'alias'), join(root, 'other-alias'), join(root, 'plain')], { encoding: 'utf8', timeout: 20_000 });
    assert.equal(run.status, 0, run.stderr);
    const [alias, other, plain] = JSON.parse(run.stdout) as (string | null)[];
    assert.equal(alias, null);
    assert.match(other ?? '', update);
    assert.match(plain ?? '', update);
  });
