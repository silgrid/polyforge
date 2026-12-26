// carries: apps/desktop/src/main/channel.ts
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { channelsFrom, DEFAULT_UPDATE_CHANNEL, isDevVersion, isUpdateChannel, UPDATE_CHANNELS } from '@polyforge/contract';
import { appRelease, CHANNEL_FILE, channelChoices, effectiveChannel, readChannelChoice, saveChannelChoice,
  selectedChannel } from '../src/main/channel.ts';
import { UPDATE_CHANNEL_LABELS } from '../src/shared/client-app-bridge.ts';

test('the public channels are release and rc, rc by default; the internal dev channel is not one to pick', () => {
  assert.deepEqual(UPDATE_CHANNELS, ['release', 'rc']);
  assert.equal(DEFAULT_UPDATE_CHANNEL, 'rc');
  assert.equal(isUpdateChannel('dev'), false);
});

test('a saved channel is read as saved; no choice reads the default', () => {
  assert.deepEqual(UPDATE_CHANNELS.map(name => effectiveChannel(name)), ['release', 'rc']);
  assert.equal(effectiveChannel(undefined), DEFAULT_UPDATE_CHANNEL);
});

test('a development app is fixed to the dev channel and its single choice; channel apps keep release and rc', () => {
  assert.deepEqual(channelChoices(true), ['dev']);
  assert.deepEqual(channelChoices(false), ['release', 'rc']);
  assert.equal(selectedChannel(true, 'release'), 'dev');
  assert.equal(selectedChannel(true, undefined), 'dev');
  assert.equal(selectedChannel(false, 'release'), 'release');
  assert.equal(selectedChannel(false, undefined), 'rc');
  assert.deepEqual(UPDATE_CHANNEL_LABELS, { release: '正式版', rc: '预览版', dev: '开发' });
});

test('a check reads the chosen channel and every steadier one; the dev channel stands alone', () => {
  assert.deepEqual(UPDATE_CHANNELS.map(channelsFrom), [['release'], ['rc', 'release']]);
  assert.deepEqual(channelsFrom('dev'), ['dev']);
});

test('the channel choice is saved in userData (mode 0600); none, a damaged or another file is no choice', async t => {
  const userData = await mkdtemp(join(tmpdir(), 'pf-channel-choice-'));
  t.after(() => rm(userData, { recursive: true, force: true }));
  assert.equal(readChannelChoice(userData), undefined);
  for (const name of UPDATE_CHANNELS) {
    await saveChannelChoice(userData, name);
    assert.equal(readChannelChoice(userData), name);
  }
  const file = join(userData, CHANNEL_FILE);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(await readFile(file, 'utf8'), '{"schema":1,"channel":"rc"}\n');
  for (const bad of ['{', JSON.stringify({ schema: 1, channel: 'stable' }), JSON.stringify({ schema: 1, channel: 'dev' }),
    JSON.stringify({ schema: 2, channel: 'rc' }), JSON.stringify({ schema: 1, channel: 'rc', extra: 1 }), JSON.stringify(null), 'x'.repeat(2000)]) {
    await writeFile(file, bad);
    assert.equal(readChannelChoice(userData), undefined, bad.slice(0, 40));
  }
});

test('the app\'s release is the version in its Resources/release.json; none without one or for an invalid one', async t => {
  const resources = await mkdtemp(join(tmpdir(), 'pf-app-release-'));
  t.after(() => rm(resources, { recursive: true, force: true }));
  assert.equal(appRelease(resources), undefined);
  const file = join(resources, 'release.json');
  await writeFile(file, JSON.stringify({ version: '0.3.0-rc.5' }));
  assert.equal(appRelease(resources), '0.3.0-rc.5');
  await writeFile(file, JSON.stringify({ version: '0.3.0-dev.20261217.1' }));
  assert.equal(appRelease(resources), '0.3.0-dev.20261217.1');
  assert.equal(isDevVersion(appRelease(resources)!), true);
  for (const bad of ['{', JSON.stringify({ version: 'v0.3.0' }), JSON.stringify({ version: 26 }), JSON.stringify([]), 'x'.repeat(70000)]) {
    await writeFile(file, bad);
    assert.equal(appRelease(resources), undefined, bad.slice(0, 40));
  }
});
