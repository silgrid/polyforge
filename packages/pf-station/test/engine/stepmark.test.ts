// The current step on the hub: every step_started event the driver logs also marks the work item's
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

test('the mark is made before the step goes on: no hub call of the step runs beside it', { timeout: 10_000 }, async () => {
  // a mark left running beside the step's own hub calls holds one more connection to the hub than the run needs
  let release: () => void = () => {};
  const held = new Promise<void>((r) => { release = r; });
  let marked = false;
  const log = stepMarkLog(
    { append: async () => {} },
    { writeAttrs: async () => { await held; marked = true; } },
    () => 'm1',
    () => {},
  );
  let appended = false;
  const done = log.append('wi_1', 'step_started', { step: 'build' }).then(() => { appended = true; });
  await new Promise((r) => setImmediate(r));
  assert.equal(appended, false, 'the append waits for the mark');
  release();
  await done;
  assert.equal(marked, true);
});

test('a mark the hub does not answer in time lets the step go on', { timeout: 10_000 }, async () => {
  const lines: string[] = [];
  const log = stepMarkLog(
    { append: async () => {} },
    { writeAttrs: () => new Promise(() => {}) },
    () => 'm1',
    (line) => lines.push(line),
    () => new Date('2026-12-07T09:00:00Z'),
    20,
  );
  await log.append('wi_1', 'step_started', { step: 'build' });
  assert.equal(lines.length, 0, 'an unanswered mark is no failure line');
});
