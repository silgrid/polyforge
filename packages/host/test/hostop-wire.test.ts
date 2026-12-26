// carries: packages/host/src/hostop/wire.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isHostOpId, isHostOpSource, newHostOpId, parseHostOpEvents, parseHostOpState } from '../src/hostop/wire.ts';

test('a host operation source is a channel digest; other source shapes are refused', { timeout: 10_000 }, () => {
  const sha256 = 'a'.repeat(64);
  assert.equal(isHostOpSource({ type: 'channel', sha256 }), true);
  assert.equal(isHostOpSource({ type: 'dev', sha256 }), false);
  assert.equal(isHostOpSource({ type: 'channel', sha256: 'A'.repeat(64) }), false);
  assert.equal(isHostOpSource({ type: 'channel', sha256: 'a'.repeat(63) }), false);
  assert.equal(isHostOpSource({ type: 'channel' }), false);
  assert.equal(isHostOpSource(null), false);
});

test('a fresh host operation id is accepted by isHostOpId and follows the op timestamp and hex format', { timeout: 10_000 }, () => {
  assert.equal(isHostOpId(newHostOpId()), true);
  assert.match(newHostOpId(4), /^op_\d{8}T\d{6}Z_[0-9a-f]{8}$/);
});

test('parses v1 state and complete events, without interpreting detail as arguments', { timeout: 10_000 }, () => {
  const state = { v: 1, id: 'op_20261211T093000Z_ab12', kind: 'upgrade', cmd: [], client: 'page', phase: 'running', step: 'migrate',
    touched: true, created: [], startedAt: '2026-12-11T09:30:00Z', attempt: 1, pid: 41237, pidStart: '42730016', bootId: '' };
  const event = (ev: string, extra = {}) => ({ t: '2026-12-11T09:30:00Z', attempt: 1, step: 'migrate', ev, ...extra });
  const jsonl = (...events: object[]) => events.map(e => `${JSON.stringify(e)}\n`).join('');
  assert.deepEqual(parseHostOpState(JSON.stringify(state)), state);
  for (const invalid of [{ v: 2 }, { id: 'bad id' }]) {
    assert.throws(() => parseHostOpState(JSON.stringify({ ...state, ...invalid })), /invalid host-op state/);
  }
  const failed = event('failed', { code: 'busy', detail: "$(printf 'not a command')" });
  const progress = event('start', { t: '2026-12-11T09:29:59Z' });
  assert.deepEqual(parseHostOpEvents(jsonl(failed, progress) + '{"t":'), [failed, progress]);
  assert.deepEqual(parseHostOpEvents(JSON.stringify(event('committed'))), []);
  assert.throws(() => parseHostOpEvents(jsonl(failed) + '{invalid}\n'), /invalid host-op event/);
});
