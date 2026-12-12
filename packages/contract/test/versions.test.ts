// carries: packages/contract/src/versions.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareHostVersions, compareVersions, localHostVersion, newerRelease, parseHostVersion, releaseVersion, satisfiesRange } from '../src/versions.ts';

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

test('host package versions: base first, a local build above its base, two local builds by time', { timeout: 10_000 }, () => {
  const order = ['0.3.0-rc.4.dev.5', '0.3.0-rc.4.dev.5-local.20261211T0930', '0.3.0-rc.4.dev.5-local.20261211T1000', '0.3.0-rc.5',
    '0.3.0-rc.5-local.20261201T0000', '0.3.0-rc.5-local.20261211T0930', '0.3.0-rc.6', '0.3.0', '0.3.0-local.20250101T0000', '0.3.1-rc.1'];
  for (let i = 0; i < order.length; i++) {
    for (let j = 0; j < order.length; j++) assert.equal(compareHostVersions(order[i]!, order[j]!), Math.sign(i - j), `${order[i]} ${order[j]}`);
  }
  // SemVer alone would rank the local build of rc.5 above rc.6.
  assert.ok(compareVersions('0.3.0-rc.5-local.20261211T0930', '0.3.0-rc.6') > 0);
});

test('a local build version names its base and a real UTC minute', { timeout: 10_000 }, () => {
  assert.equal(localHostVersion('0.3.0-rc.5', new Date('2026-12-11T09:30:59.900Z')), '0.3.0-rc.5-local.20261211T0930');
  assert.deepEqual(parseHostVersion('0.3.0-rc.5-local.20261211T0930'), { base: '0.3.0-rc.5', local: '20261211T0930' });
  assert.deepEqual(parseHostVersion('0.3.0-rc.5'), { base: '0.3.0-rc.5', local: null });
  for (const bad of ['0.3.0-rc.5-local.20261311T0930', '0.3.0-rc.5-local.20260229T0930', '0.3.0-rc.5-local.20261211T2400',
    '0.3.0-rc.5-local.20261211T093015', '0.3.0-rc.5-local.20261211T0930-local.20261211T0931',
    'v0.3.0-rc.5', '0.3.0-beta.1-local.20261211T0930', '0.3.0-rc.5-local.x', '', 5]) assert.equal(parseHostVersion(bad), undefined, String(bad));
  assert.throws(() => localHostVersion('0.3.0-beta.1', new Date()), TypeError);
  assert.throws(() => compareHostVersions('0.3.0-rc.5', 'nope'), TypeError);
});
