// carries: apps/desktop/src/main/offline-reason.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyVersionAnswer, connectionReportAfterProbe, hostVersionIssue, offlineReasonOf, versionAnswerOf } from '../src/main/offline-reason.ts';

test('a probe\'s failure code says why the row is offline: unreachable, untrusted or changed pinned certificate, https-required', () => {
  for (const code of ['unreachable', 'timeout', 'not-workstation'] as const) {
    assert.equal(offlineReasonOf(code, false), 'unreachable', code);
  }
  // A pinned row's TLS failure is the host's own certificate having changed; an unpinned one is untrusted.
  assert.equal(offlineReasonOf('tls', true), 'cert-mismatch');
  assert.equal(offlineReasonOf('tls', false), 'cert-untrusted');
  assert.equal(offlineReasonOf('https-required' as never, false), 'https-required');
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

test('a /api/version answer is classified once for both open and connect, keeping caller policies apart', () => {
  assert.deepEqual(classifyVersionAnswer(200, '{"version":"1"}'), { kind: 'declaration', info: { version: '1' } });
  assert.deepEqual(classifyVersionAnswer(200, '<html>'), { kind: 'unparsed' });
  assert.deepEqual(classifyVersionAnswer(401, 'x'), { kind: 'unauthorized' });
  assert.deepEqual(classifyVersionAnswer(404, 'x'), { kind: 'missing-endpoint' });
  assert.deepEqual(classifyVersionAnswer(503, 'x'), { kind: 'unavailable', status: 503 });
});

test('the version declaration is judged by the native connect\'s rules', () => {
  const client = '0.4.0', minHost = '0.3.0-rc.5';
  assert.deepEqual(hostVersionIssue(undefined, client, minHost), { issue: 'invalid' });
  assert.deepEqual(hostVersionIssue({ version: 'x', minClient: '0.3.0' }, client, minHost), { issue: 'invalid' });
  assert.deepEqual(hostVersionIssue({ version: '0.4.0', minClient: '0.3.0', extra: 1 }, client, minHost), undefined);
  assert.deepEqual(hostVersionIssue({ version: '0.4.0', minClient: '0.5.0' }, client, minHost), { issue: 'client-outdated', need: '0.5.0' });
  assert.deepEqual(hostVersionIssue({ version: '0.3.0-rc.4', minClient: '0.3.0' }, client, minHost), { issue: 'host-outdated', need: minHost });
});

test('a connection report after a failed probe marks unreachable or unexplained rows disconnected, and keeps named verdicts', () => {
  assert.equal(connectionReportAfterProbe(true), undefined);
  assert.equal(connectionReportAfterProbe(true, { status: 'offline', reason: 'auth-expired' }), undefined);
  assert.deepEqual(connectionReportAfterProbe(false, { status: 'offline', reason: 'unreachable' }), { status: 'offline', reason: 'disconnected' });
  assert.deepEqual(connectionReportAfterProbe(false, { status: 'offline' }), { status: 'offline', reason: 'disconnected' });
  assert.deepEqual(connectionReportAfterProbe(false), { status: 'offline', reason: 'disconnected' });
  for (const reason of ['cert-mismatch', 'cert-untrusted', 'https-required', 'auth-expired', 'incompatible'] as const) {
    assert.equal(connectionReportAfterProbe(false, { status: 'offline', reason }), undefined, reason);
  }
  assert.equal(connectionReportAfterProbe(false, { status: 'host-mismatch' }), undefined);
  assert.equal(connectionReportAfterProbe(false, { status: 'unchecked', reason: 'https-required' }), undefined);
});
