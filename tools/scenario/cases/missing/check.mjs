import assert from 'node:assert/strict';
import { next, ordered, session } from '../../lib/inspect.mjs';

export default function check(ctx) {
  const [a, partial, b, c] = ordered(ctx, ['a', 'b', 'b', 'c']);
  next(session(ctx, a).decision, 'b');
  const { decision } = session(ctx, partial, { missing: true });
  assert.equal(decision.target, 'b');
  assert.ok(['next', 'rework'].includes(decision.action));
  next(session(ctx, b).decision, 'c');
  next(session(ctx, c).decision, undefined, 'done');
}
