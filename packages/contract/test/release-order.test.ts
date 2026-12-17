// carries: packages/contract/src/release-order.mjs conformance/tables/release-versions.json
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { compareReleaseVersions, parseReleasePayloadVersion, parseReleaseTag } from '../src/release-order.mjs';
import type { ParsedReleaseVersion } from '../src/release-order.mjs';

const cases = JSON.parse(readFileSync(new URL('../../../conformance/tables/release-versions.json', import.meta.url), 'utf8')) as {
  ordered: [payload: string, tag: string][];
  invalidPayloads: unknown[];
  invalidTags: unknown[];
  parsed: ParsedReleaseVersion[];
  lengthBound: { prefix: string; digit: string; maxPayloadLength: number };
};

const timeout = 10_000;

test('release order: every pair of payload versions and tags', { timeout }, () => {
  for (const [i, [payload, tag]] of cases.ordered.entries()) {
    assert.equal(parseReleasePayloadVersion(payload)?.version, payload);
    assert.deepEqual(parseReleaseTag(tag), parseReleasePayloadVersion(payload));
    for (const [j, [other]] of cases.ordered.entries()) {
      assert.equal(compareReleaseVersions(payload, other), Math.sign(i - j), `${payload} vs ${other}`);
    }
  }
});

test('release parsing: only the chosen spelling, and a typed anchor', { timeout }, () => {
  for (const expected of cases.parsed) assert.deepEqual(parseReleasePayloadVersion(expected.version), expected);
  for (const value of cases.invalidPayloads) {
    assert.equal(parseReleasePayloadVersion(value), undefined, JSON.stringify(value));
    if (typeof value === 'string') {
      assert.throws(() => compareReleaseVersions(value, '0.3.0'), TypeError);
      assert.throws(() => compareReleaseVersions('0.3.0', value), TypeError);
    }
  }
  for (const value of cases.invalidTags) assert.equal(parseReleaseTag(value), undefined, JSON.stringify(value));
});

test('the payload length limit also applies after removing the tag prefix', { timeout }, () => {
  const { prefix, digit, maxPayloadLength } = cases.lengthBound;
  const edge = prefix + digit.repeat(maxPayloadLength - prefix.length);
  assert.equal(parseReleasePayloadVersion(edge)?.version, edge);
  assert.equal(parseReleaseTag(`v${edge}`)?.version, edge);
  assert.equal(compareReleaseVersions(edge, '0.3.0-rc.4'), -1);
  assert.equal(parseReleasePayloadVersion(edge + digit), undefined);
  assert.equal(parseReleaseTag(`v${edge}${digit}`), undefined);
});

test('dev channel versions parse as dev and order by core, date and serial', { timeout }, () => {
  const versions = [
    '0.3.0-dev.20261217.1',
    '0.3.0-dev.20261217.2',
    '0.3.0-dev.20261217.10',
    '0.3.0-dev.20261218.1',
    '0.3.1-dev.20261217.1',
  ];
  for (const version of versions) {
    const parsed = parseReleasePayloadVersion(version);
    assert.deepEqual(parsed, { version, kind: 'dev', anchor: version, development: null });
    assert.deepEqual(parseReleaseTag(`v${version}`), parsed);
  }
  for (const [i, version] of versions.entries()) {
    for (const [j, other] of versions.entries()) {
      assert.equal(compareReleaseVersions(version, other), Math.sign(i - j), `${version} vs ${other}`);
    }
  }
  assert.equal(parseReleasePayloadVersion('0.3.0-dev.23')?.kind, 'legacy-dev');
  assert.equal(parseReleasePayloadVersion('0.3.0-dev.20261217.0'), undefined);
  assert.equal(parseReleasePayloadVersion('0.3.0-dev.2026121.1'), undefined);
  assert.equal(parseReleasePayloadVersion('0.3.0-local.20261217T0000'), undefined);
  assert.doesNotThrow(() => compareReleaseVersions('0.3.0-dev.20261217.1', '0.3.0-rc.5'));
  assert.doesNotThrow(() => compareReleaseVersions('0.3.0-rc.5', '0.3.0-dev.20261217.1'));
});
