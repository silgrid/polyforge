// carries: packages/contract/src/mail-wait.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { failure, PfError } from '@polyforge/kernel';
import { mailWait, reasonCode } from '@polyforge/contract';

for (const [reason, expected] of [
  ['claude-steer-not-ready', 'notice'], ['claude-self-started', 'notice'], ['pi-compacting', 'notice'],
  ['turn-busy', 'notice'], ['turn-starting', 'notice'], ['lifecycle', 'notice'],
  ['turn-stopping', 'later'], ['turn-ended', 'later'], ['session-busy', 'later'],
  ['session-stopped', 'stopped'],
  ['not-running', undefined], ['steer-unsupported', undefined], ['refused', undefined],
] as const) {
  test(`a letter refused with ${reason} waits: ${expected ?? 'no'}`, () => {
    assert.equal(mailWait(reasonCode(failure(409, 'any words', { accepted: false, reason }))), expected);
  });
}

test('the words of a refusal decide nothing', () => {
  for (const error of [new PfError('', 'Session is not running.'), new Error('session-busy'), failure(409, 'turn-busy', { accepted: false }), 'lifecycle', undefined,
    Object.assign(new Error('refused by another command'), { extra: { reason: 'turn-busy' } })]) {
    assert.equal(mailWait(reasonCode(error)), undefined);
  }
});
