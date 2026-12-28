// carries: apps/desktop/src/main/host-status.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHostStatus } from '../src/main/host-status.ts';
import type { WorkstationFailure, WorkstationFailureCode } from '../src/shared/client-app-bridge.ts';

const noHosts = { remotes: { get: () => undefined, list: () => [] }, request: () => Promise.reject(new Error('no host to ask')) };

function fixture() {
  const announced: number[] = [];
  const { statuses, setStatus, noteResult } = createHostStatus({ ...noHosts, announce: () => announced.push(announced.length) });
  return {
    setStatus, noteResult, announced,
    entry: (id: string) => statuses.get(id),
  };
}

const failure = (code: WorkstationFailureCode): WorkstationFailure => ({ ok: false, code, message: '' });

test('a failed sign-in keeps the offline row\'s reason, so its reconnect entries stay', () => {
  const f = fixture();
  f.setStatus('r-1', 'offline', 'unreachable');
  f.noteResult('r-1', failure('unreachable'), false);
  assert.equal(f.entry('r-1')?.status, 'offline');
  assert.equal(f.entry('r-1')?.reason, 'unreachable');
  f.noteResult('r-1', failure('timeout'), false);
  assert.equal(f.entry('r-1')?.reason, 'unreachable');
});

test('a pinned row\'s TLS failure while opening is the host\'s changed certificate', () => {
  const f = fixture();
  f.noteResult('r-1', failure('tls'), true);
  assert.equal(f.entry('r-1')?.status, 'offline');
  assert.equal(f.entry('r-1')?.reason, 'cert-mismatch');
});

test('a TLS failure without a pin is an untrusted certificate, not a plain offline badge', () => {
  const f = fixture();
  f.noteResult('r-1', failure('tls'), false);
  assert.equal(f.entry('r-1')?.status, 'offline');
  assert.equal(f.entry('r-1')?.reason, 'cert-untrusted');
});

test('a successful sign-in clears a refused saved host key', () => {
  const f = fixture();
  f.setStatus('r-1', 'offline', 'auth-expired');
  f.noteResult('r-1', { ok: true }, true);
  assert.equal(f.entry('r-1')?.status, 'online');
  assert.equal(f.entry('r-1')?.reason, undefined);
});

test('a code the reason lines say nothing about leaves the row as it was', () => {
  const f = fixture();
  f.setStatus('r-1', 'offline', 'auth-expired');
  const before = f.entry('r-1');
  f.noteResult('r-1', failure('key-rejected'), true);
  assert.equal(f.entry('r-1'), before);
});

test('an online background probe keeps the refused-key reason but stamps checkedAt so it is not re-probed', () => {
  const announced: number[] = [];
  let now = 0;
  const { statuses, setStatus, probedOnline } = createHostStatus({
    ...noHosts, announce: () => announced.push(announced.length), now: () => now });
  setStatus('r-1', 'offline', 'auth-expired');
  const before = statuses.get('r-1')!;
  now = before.checkedAt + 5000;
  probedOnline('r-1');
  const after = statuses.get('r-1')!;
  assert.equal(after.status, 'offline');
  assert.equal(after.reason, 'auth-expired');
  assert.equal(after.checkedAt, now);
  assert.equal(announced.length, 1);
  setStatus('r-2', 'offline', 'unreachable');
  probedOnline('r-2');
  assert.equal(statuses.get('r-2')?.status, 'online');
  assert.equal(statuses.get('r-2')?.reason, undefined);
});
