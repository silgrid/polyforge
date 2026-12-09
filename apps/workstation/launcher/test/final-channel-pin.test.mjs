// carries: apps/workstation/boot/dev-channel-pin.mjs apps/workstation/launcher/dev-channel-pin.mjs
import assert from 'node:assert/strict';
import { createPublicKey } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { readDevChannel } from '../dev-channel-pin.mjs';
import { channelKey, directory } from './fixtures.mjs';

const timeout = 10_000;
test('final dev URL is admitted only beside the migrated public RC pin', { timeout }, async t => {
  const dir = await directory(t);
  const publicPin = channelKey('rc', '/channels/rc', 'test');
  const dev = channelKey('dev', '/channels/dev', 'devbundle');
  await writeFile(join(dir, 'dev-channel.json'), dev.channelJson(['https://download.example.invalid']));
  const image = { ...publicPin, key: createPublicKey(publicPin.publicKeyPem), arch: 'amd64' };
  assert.equal(readDevChannel(dir, image)?.root, '/channels/dev');
  for (const patch of [{ channel: 'dev', root: '/channels/dev' }, { root: '/channel/rc' },
    { channel: 'release', root: '/channels/release' }, { root: '/channels/test' }]) {
    assert.equal(readDevChannel(dir, { ...image, ...patch }), undefined);
  }
  for (const root of ['/channel/dev', '/channels/development', '/channels/rc', '/channels/release']) {
    await writeFile(join(dir, 'dev-channel.json'), JSON.stringify({ ...JSON.parse(dev.channelJson(['https://download.example.invalid'])), root }));
    assert.equal(readDevChannel(dir, image), undefined, root);
  }
});
