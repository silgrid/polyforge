// carries: apps/desktop/src/main/offline-reason.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hostVersionIssue, offlineReasonOf } from '../src/main/offline-reason.ts';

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

test('the version declaration is judged by the native connect\'s rules', () => {
  const client = '0.4.0', minHost = '0.3.0-rc.5';
  assert.deepEqual(hostVersionIssue(undefined, client, minHost), { issue: 'invalid' });
  assert.deepEqual(hostVersionIssue({ version: 'x', minClient: '0.3.0' }, client, minHost), { issue: 'invalid' });
  assert.deepEqual(hostVersionIssue({ version: '0.4.0', minClient: '0.3.0', extra: 1 }, client, minHost), undefined);
  assert.deepEqual(hostVersionIssue({ version: '0.4.0', minClient: '0.5.0' }, client, minHost), { issue: 'client-outdated', need: '0.5.0' });
  assert.deepEqual(hostVersionIssue({ version: '0.3.0-rc.4', minClient: '0.3.0' }, client, minHost), { issue: 'host-outdated', need: minHost });
});
