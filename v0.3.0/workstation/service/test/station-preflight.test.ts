// carries: v0.3.0/workstation/service/station-preflight.ts
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { stationPreflight } from '../station-preflight.ts';

const update = /^需要更新 Mac 应用\/工作站镜像：/;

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
    assert.match(issue ?? '', /HOME（.*）不在工作站状态目录 .* 内/, home);
  }

  const one = stationPreflight(state, { PI_CODING_AGENT_DIR: '' }, join(state, 'home'));
  assert.match(one ?? '', update);
  assert.match(one ?? '', /：镜像仍设置了 PI_CODING_AGENT_DIR。$/);
  assert.doesNotMatch(one ?? '', /HOME/);
  const both = stationPreflight(state, { PI_CODING_AGENT_DIR: '/a', CLAUDE_CONFIG_DIR: '/b' }, outside);
  assert.match(both ?? '', update);
  assert.equal(both, `需要更新 Mac 应用/工作站镜像：HOME（${outside}）不在工作站状态目录 ${state} 内；镜像仍设置了 PI_CODING_AGENT_DIR、CLAUDE_CONFIG_DIR。`);
});
