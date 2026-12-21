// carries: packages/contract/src/versions.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clientMinVersion, compareHostVersions, compareVersions, isDevVersion, newerRelease, parseHostVersion, releaseVersion, satisfiesRange } from '../src/versions.ts';

test('versions compare as numbers, a release after its pre-releases', { timeout: 10_000 }, () => {
  const order = ['0.2.9', '0.3.0-dev.2', '0.3.0-dev.10', '0.3.0-dev.26', '0.3.0-gmi.1', '0.3.0', '0.3.1-dev.1', '0.10.0', '1.99.9', '1.104.7',
    '1.104.10', '1.106.2', '1.110.0', '2.0.0', '2.81.0', '2.100.0'];
  for (let i = 0; i < order.length; i++) {
    for (let j = 0; j < order.length; j++) assert.equal(Math.sign(compareVersions(order[i], order[j])), Math.sign(i - j), `${order[i]} ${order[j]}`);
  }
});

// SemVer precedence of the dotted versions compareVersions orders; a Polyforge release orders by release-order.mjs
// instead (newerRelease below).
const RELEASE_ORDER = ['0.2.9', '0.3.0-dev.9', '0.3.0-dev.10', '0.3.0-dev.31', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.10', '0.3.0',
  '0.3.1-dev.1', '0.3.1-rc.1', '0.3.1', '0.10.0'];
test('SemVer order: dev.N < rc.N < X.Y.Z (0.3.0-rc.1 sorts above every dev build)', { timeout: 10_000 }, () => {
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

test('newerRelease: the release order (X.dev.N before X, the bridge rc.3.1), false for anything that is no release', { timeout: 10_000 }, () => {
  const order = ['0.3.0-rc.3', '0.3.0-rc.3.1', '0.3.0-rc.4.dev.1', '0.3.0-rc.4', '0.3.0.dev.1', '0.3.0'];
  for (let i = 0; i < order.length; i++) {
    for (let j = 0; j < order.length; j++) assert.equal(newerRelease(order[i], order[j]), i > j, `${order[i]} ${order[j]}`);
  }
  // compareVersions (SemVer) puts X.dev.N after X: releases never use it.
  assert.ok(compareVersions('0.3.0-rc.4.dev.1', '0.3.0-rc.4') > 0);
  for (const [a, b] of [['0.3.0-beta.1', '0.2.9'], ['0.3.1', 'v0.3.0'], ['0.3.0-rc.3.2', '0.3.0']]) assert.equal(newerRelease(a, b), false, `${a} ${b}`);
});

test('engines ranges: comparators, caret, tilde, x-ranges, hyphen and ||; an unknown form is undefined', { timeout: 10_000 }, () => {
  const cases: [string, string, boolean | undefined][] = [
    ['22.19.0', '>=22.19.0', true], ['22.18.9', '>=22.19.0', false], ['v24.12.0', '>=22.19.0', true], ['18.19.1', '>=20', false],
    ['20.0.0', '>= 20', true], ['20.1.0', '>20', false], ['21.0.0', '>20', true], ['20.9.9', '<=20', true], ['21.0.0', '<=20', false],
    ['19.9.9', '<20', true], ['20.0.0', '<20', false], ['18.0.0', '=18.0.0', true], ['18.0.1', '18.0.0', false],
    ['18.5.0', '18', true], ['19.0.0', '18.x', false], ['18.5.0', '18.x', true], ['1.0.0', '*', true], ['1.0.0', '', true],
    ['1.9.9', '^1.2.3', true], ['2.0.0', '^1.2.3', false], ['1.2.2', '^1.2.3', false], ['0.2.9', '^0.2.3', true], ['0.3.0', '^0.2.3', false],
    ['0.0.3', '^0.0.3', true], ['0.0.4', '^0.0.3', false], ['0.0.9', '^0.0', true], ['0.1.0', '^0.0', false], ['0.9.0', '^0', true],
    ['1.2.9', '~1.2.3', true], ['1.3.0', '~1.2.3', false], ['1.9.0', '~1', true], ['2.0.0', '~1', false],
    ['20.5.0', '^18 || ^20', true], ['19.0.0', '^18 || ^20', false], ['22.0.0', '>=18 <21 || >=22', true], ['21.5.0', '>=18 <21 || >=22', false],
    ['20.5.0', '18 - 20', true], ['21.0.0', '18 - 20.4.0', false],
    ['20.0.0', '>=20.0.0-rc.1', undefined], ['20.0.0', 'latest', undefined], ['20.0.0', '1.x.3', undefined], ['nope', '>=1', undefined],
  ];
  for (const [version, range, want] of cases) assert.equal(satisfiesRange(version, range), want, `${version} ${range}`);
});

test('development versions are exactly X.Y.Z-dev.YYYYMMDD.N', { timeout: 10_000 }, () => {
  for (const version of ['0.3.0-dev.20261217.1', '0.3.0-dev.20261217.12']) assert.equal(isDevVersion(version), true, version);
  for (const version of ['0.3.0', '0.3.0-rc.5', '0.3.0-rc.4.dev.1', '0.3.0-dev.26', '0.3.0.dev.1', 'v0.3.0']) {
    assert.equal(isDevVersion(version), false, version);
  }
});

test('host package versions: dev versions order by base, date and sequence; releases by the release order', { timeout: 10_000 }, () => {
  const releases = ['0.3.0-rc.4.dev.5', '0.3.0-rc.5', '0.3.0-rc.6', '0.3.0', '0.3.1-rc.1'];
  for (let i = 0; i < releases.length; i++) {
    for (let j = 0; j < releases.length; j++) assert.equal(compareHostVersions(releases[i]!, releases[j]!), Math.sign(i - j), `${releases[i]} ${releases[j]}`);
  }
  const order = ['0.3.0-dev.20261216.1', '0.3.0-dev.20261217.1', '0.3.0-dev.20261217.2',
    '0.3.0-dev.20261217.10', '0.3.0-dev.20261218.1', '0.3.1-dev.20261217.1'];
  for (let i = 0; i < order.length; i++) {
    for (let j = 0; j < order.length; j++) assert.equal(compareHostVersions(order[i]!, order[j]!), Math.sign(i - j), `${order[i]} ${order[j]}`);
  }
  assert.equal(compareHostVersions('0.3.0-rc.5', '0.3.0-dev.20261217.1'), -1);
  assert.equal(compareHostVersions('0.3.0-dev.20261217.1', '0.3.0'), -1);
  assert.equal(compareHostVersions('0.3.0-dev.20261217.1', '0.3.0.dev.1'), -1);
  assert.equal(compareHostVersions('0.3.0-dev.31', '0.3.0-rc.5'), -1);
  for (const [a, b] of [['0.3.0-dev.20261217.1', '0.3.0-rc.5'], ['0.3.0-dev.20261217.1', '0.3.0'], ['0.3.1-dev.20261217.1', '0.3.0-rc.9']]) {
    const forward = compareHostVersions(a!, b!), backward = compareHostVersions(b!, a!);
    assert.equal(Math.sign(forward), -Math.sign(backward), `${a} ${b}`);
    assert.notEqual(forward, 0, `${a} ${b}`);
  }
  assert.throws(() => compareHostVersions('0.3.0-rc.5', 'nope'), TypeError);
});

test('a development version parses to its base release and date-sequence stamp', { timeout: 10_000 }, () => {
  assert.deepEqual(parseHostVersion('0.3.0-dev.20261217.1'), { base: '0.3.0', dev: '20261217.1' });
  assert.deepEqual(parseHostVersion('0.3.0-dev.20261217.12'), { base: '0.3.0', dev: '20261217.12' });
  assert.deepEqual(parseHostVersion('0.3.0-rc.5'), { base: '0.3.0-rc.5', dev: null });
  for (const bad of ['v0.3.0-rc.5', '0.3.0-beta.1', '0.3.0-dev.20261217.0',
    '0.3.0-dev.2026121.1', '01.3.0-dev.20261217.1', '0.3.0-dev.20261217.1.2', '', 5]) assert.equal(parseHostVersion(bad), undefined, String(bad));
});

test('newerRelease covers development versions in their own order', { timeout: 10_000 }, () => {
  const order = ['0.3.0-dev.20261216.1', '0.3.0-dev.20261217.1', '0.3.0-dev.20261217.2', '0.3.0-dev.20261218.1'];
  for (let i = 0; i < order.length; i++) {
    for (let j = 0; j < order.length; j++) assert.equal(newerRelease(order[i]!, order[j]!), i > j, `${order[i]} ${order[j]}`);
  }
  assert.equal(newerRelease('0.3.0-dev.20261217.1', '0.3.0-rc.5'), true);
  assert.equal(newerRelease('0.3.0-rc.5', '0.3.0-dev.20261217.1'), false);
});

test('the minClient check uses the base release of a development client', { timeout: 10_000 }, () => {
  assert.equal(clientMinVersion('0.3.0-dev.20261217.4'), '0.3.0');
  assert.equal(clientMinVersion('0.3.0-rc.5'), '0.3.0-rc.5');
  assert.equal(clientMinVersion('0.3.0'), '0.3.0');
});
