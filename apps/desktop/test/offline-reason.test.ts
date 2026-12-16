// carries: apps/desktop/src/main/offline-reason.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hostVersionIssue, offlineReasonOf, versionAnswerOf } from '../src/main/offline-reason.ts';

test('a probe\'s failure code says why the row is offline: unreachable for a network failure or an unrecognizable answer, a changed pinned certificate otherwise', () => {
  for (const code of ['unreachable', 'timeout', 'not-workstation'] as const) {
    assert.equal(offlineReasonOf(code, false), 'unreachable', code);
  }
  assert.equal(offlineReasonOf('tls', true), 'cert-mismatch');
  // The pin is what makes a TLS failure the host\'s own certificate having changed.
  assert.equal(offlineReasonOf('tls', false), undefined);
});

test('failure codes the reason lines say nothing about keep the plain offline badge', () => {
  for (const code of ['rate-limited', 'key-rejected', 'load-failed', 'busy', 'host-mismatch'] as const) {
    assert.equal(offlineReasonOf(code, true), undefined, code);
  }
});

test('a /api/version answer\'s status carries a verdict only when the declaration arrived', () => {
  assert.equal(versionAnswerOf(200), 'body');
  // A host without the endpoint declares nothing this client could ever work with.
  assert.equal(versionAnswerOf(404), 'invalid');
  // A restarting host\'s passing 502, or any other status, is no answer: the open goes on and fails in its own words.
  for (const status of [301, 400, 401, 500, 502, 503]) assert.equal(versionAnswerOf(status), 'none', String(status));
});

test('the version declaration is judged by the native connect\'s rules', () => {
  const client = '0.4.0', minHost = '0.3.0-rc.5';
  assert.deepEqual(hostVersionIssue(undefined, client, minHost), { issue: 'invalid' });
  assert.deepEqual(hostVersionIssue({ version: 'x', minClient: '0.3.0' }, client, minHost), { issue: 'invalid' });
  assert.deepEqual(hostVersionIssue({ version: '0.4.0', minClient: '0.3.0', extra: 1 }, client, minHost), undefined);
  assert.deepEqual(hostVersionIssue({ version: '0.4.0', minClient: '0.5.0' }, client, minHost), { issue: 'client-outdated', need: '0.5.0' });
  assert.deepEqual(hostVersionIssue({ version: '0.3.0-rc.4', minClient: '0.3.0' }, client, minHost), { issue: 'host-outdated', need: minHost });
});
