import assert from 'node:assert/strict';
import { next, one, ordered, owner } from '../../lib/inspect.mjs';

export default function check(ctx) {
  const starts = ordered(ctx, ['a', 'a'], 'needs_owner');
  for (const start of starts) assert.equal(start.end.kind, 'step.ended');
  const { handoffs, dispatches } = ctx.items.W1;
  assert.deepEqual(handoffs, []);
  assert.deepEqual(dispatches.map(d => [d.step, d.step_n, d.resume]), [['a', 1, false], ['a', 2, true]]);
  next(one(starts[1].decisions), undefined, 'park');
  owner(ctx, starts[1].end.seq);
}
