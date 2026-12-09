// carries: packages/shared/src/versions.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { aihubTooOld, compareVersions, minAihubVersion, releaseVersion } from '../src/versions.ts';

test('versions compare as numbers, a release after its pre-releases', { timeout: 10_000 }, () => {
  const order = ['0.2.9', '0.3.0-dev.2', '0.3.0-dev.10', '0.3.0-dev.26', '0.3.0-gmi.1', '0.3.0', '0.3.1-dev.1', '0.10.0', '1.99.9', '1.104.7',
    '1.104.10', '1.106.2', '1.110.0', '2.0.0', '2.81.0', '2.100.0'];
  for (let i = 0; i < order.length; i++) {
    for (let j = 0; j < order.length; j++) assert.equal(Math.sign(compareVersions(order[i], order[j])), Math.sign(i - j), `${order[i]} ${order[j]}`);
  }
});

// The release order (SemVer precedence; the same chain as apps/client/test/workstation-install.test.ts, the kit's
// tools/release/test/run-tests.sh and the deploy and release scripts' Go tests): every pair compares by position.
const RELEASE_ORDER = ['0.2.9', '0.3.0-dev.9', '0.3.0-dev.10', '0.3.0-dev.31', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.10', '0.3.0',
  '0.3.1-dev.1', '0.3.1-rc.1', '0.3.1', '0.10.0'];
test('the release order: dev.N < rc.N < X.Y.Z (0.3.0-rc.1 sorts above every dev build)', { timeout: 10_000 }, () => {
  for (let i = 0; i < RELEASE_ORDER.length; i++) {
    for (let j = 0; j < RELEASE_ORDER.length; j++) {
      assert.equal(Math.sign(compareVersions(RELEASE_ORDER[i], RELEASE_ORDER[j])), Math.sign(i - j), `${RELEASE_ORDER[i]} ${RELEASE_ORDER[j]}`);
    }
  }
  for (const version of RELEASE_ORDER) assert.match(version, releaseVersion);
});

test('a missing number counts as 0; pre-release identifiers by semver precedence', { timeout: 10_000 }, () => {
  assert.equal(compareVersions('1.104', '1.104.0'), 0);
  assert.equal(compareVersions('1.104.7', '1.104.7'), 0);
  assert.ok(compareVersions('1.0.0-alpha', '1.0.0-alpha.1') < 0);
  assert.ok(compareVersions('1.0.0-alpha.1', '1.0.0-alpha.beta') < 0);
  assert.ok(compareVersions('1.0.0-beta.11', '1.0.0-rc.1') < 0);
  assert.ok(compareVersions('1.77.35-t2c', '1.104.7') < 0);
});

test('a release version is X.Y.Z with an optional pre-release, nothing else', { timeout: 10_000 }, () => {
  for (const version of ['0.3.0', '0.3.0-dev.26', '10.0.1-rc.1-x']) assert.match(version, releaseVersion);
  for (const version of ['v0.3.0', '0.3', '01.0.0', '0.3.0+b1', '0.3.0-', '0.3.0-dev..1']) assert.doesNotMatch(version, releaseVersion);
});

// The host and its AIHub upgrade together: the host declares the oldest AIHub release it works with, a release no
// newer than the host itself; an AIHub reporting an older release, or none at all, is too old, and a build that is no
// release (`dev`, an empty answer) never holds the host back.
test('the declared minimum AIHub version is a release no newer than the host and only an older or unreported AIHub is too old', { timeout: 10_000 }, () => {
  assert.match(minAihubVersion, releaseVersion);
  const host = JSON.parse(readFileSync(new URL('../../../apps/workstation/service/package.json', import.meta.url), 'utf8')).version;
  assert.ok(compareVersions(minAihubVersion, host) <= 0, `${minAihubVersion} is newer than the host ${host}`);

  const min = '0.3.0-rc.4';
  const table: [string | null, boolean][] = [
    [null, true],
    ['v0.3.0-rc.1', true],
    ['0.3.0-rc.4', false],
    ['v0.3.0', false],
    ['0.3.0-rc.10', false],
    ['dev', false],
    ['', false],
  ];
  for (const [reported, tooOld] of table) assert.equal(aihubTooOld(reported, min), tooOld, `${JSON.stringify(reported)} against ${min}`);
});
