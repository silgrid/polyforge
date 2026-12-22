import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LANE_FORMAT, type LaneMetric, type LaneStep } from '../src/index.ts';

test('lane steps carry an optional summary-column metric', () => {
  const metrics: LaneMetric[] = ['review', 'fixup', 'verification'];
  const steps: LaneStep[] = metrics.map(metric => ({ id: metric, run: 'session', metric }));
  const plain: LaneStep = { id: 'plain', run: 'session' };
  assert.equal(LANE_FORMAT, 1);
  assert.deepEqual(steps.map(step => step.metric), metrics);
  assert.equal(plain.metric, undefined);
});
