// The current step on the hub (polyforge#346): every step_started event the driver logs also marks the work item's
// current_step at the hub, best effort; other events, and a failed mark, change nothing else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stepMarkLog } from '../../src/engine/stepmark.ts';

test('a started step is marked {step, since, machine}; the event log gets every event; a failed mark is a log line', { timeout: 10_000 }, async () => {
  const logged: string[] = [];
  const writes: Array<{ wi: string; key: string; value: string }> = [];
  const lines: string[] = [];
  let fail = false;
  const log = stepMarkLog(
    { append: async (wi, kind) => void logged.push(`${wi} ${kind}`) },
    { writeAttrs: async (wi, req) => {
      if (fail) throw new Error('hub down');
      writes.push({ wi, key: req.key, value: req.value.text });
    } },
    () => 'm1',
    (line) => lines.push(line),
    () => new Date('2026-12-07T09:00:00.123Z'),
  );
  await log.append('wi_1', 'step_started', { step: 'build', spawn_n: 1 });
  await log.append('wi_1', 'step_done', { step: 'build' });
  await log.append('', 'step_started', { step: 'x' });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(logged, ['wi_1 step_started', 'wi_1 step_done', ' step_started']);
  assert.deepEqual(writes, [{ wi: 'wi_1', key: 'current_step', value: '{"machine":"m1","since":"2026-12-07T09:00:00Z","step":"build"}' }]);
  fail = true;
  await log.append('wi_1', 'step_started', { step: 'review' });
  await new Promise((r) => setImmediate(r));
  assert.equal(lines.length, 1);
  assert.ok(lines[0]!.includes('the current step review was not marked'), lines[0]);
});
