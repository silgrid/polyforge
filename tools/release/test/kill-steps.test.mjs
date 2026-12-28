import assert from 'node:assert/strict';
import { test } from 'node:test';
import { killAtEachStep } from '../lib/smoke/kill-steps.ts';

const at = step => ({ status: 'running', events: [{ step, ev: 'start' }] });
const run = (kill, polls = [at('stop'), at('stop'), at('switch'), { status: 'rolled-back', events: [] }]) => {
  const reconnects = [];
  return killAtEachStep(async () => polls.shift(), kill, async () => { reconnects.push(polls.length); }, async () => {})
    .then(killed => ({ killed, reconnects }));
};

test('每一步杀一次：只记真杀到的那几步', async () => {
  let calls = 0;
  const { killed, reconnects } = await run(() => { if (++calls === 1) throw new Error('no process found'); });
  assert.deepEqual([calls, killed, reconnects.length], [2, ['switch'], 2]);
});

test('一次都没有杀到 → 失败', async () => {
  await assert.rejects(run(() => { throw new Error('no process found'); }), /no kill hit a process \(2 step\(s\) seen\)/);
});
