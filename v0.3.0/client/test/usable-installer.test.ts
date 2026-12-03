// carries: v0.3.0/client/src/renderer/client-workstations.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { usableInstaller } from '../src/renderer/client-workstations.ts';

test('the page installs only with an installer whose sha256 the app names; a Mac app before dev.26 names none', () => {
  const source = { url: 'https://dl.polyforge.silgrid.ai/channels/dev/installer/polyforge-host-installer-v0.3.0-dev.26.tar.gz',
    version: 'v0.3.0-dev.26', sha256: 'a'.repeat(64), size: 15000 };
  assert.deepEqual(usableInstaller(source), source);
  // dev.25's answer: the old server's bundle for --version, pulled from ghcr.io.
  assert.equal(usableInstaller({ url: 'http://34.84.200.247:30081/install/polyforge-host-installer-v0.3.0-dev.25.tar.gz', version: 'v0.3.0-dev.25' }), null);
  for (const bad of [null, undefined, {}, { ...source, sha256: 'A'.repeat(64) }, { ...source, url: 1 }]) assert.equal(usableInstaller(bad), null);
});
