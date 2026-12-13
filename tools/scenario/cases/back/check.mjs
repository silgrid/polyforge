import assert from 'node:assert/strict';
import { next, ordered, session } from '../../lib/inspect.mjs';

export default function check(ctx) {
  const [a, red, retry, green] = ordered(ctx, ['a', 'b', 'a', 'b']);
  next(session(ctx, a).decision, 'b');
  next(session(ctx, red, { label: 'check', exit: 1 }).decision, 'a', 'rework');
  next(session(ctx, retry).decision, 'b');
  next(session(ctx, green, { label: 'check' }).decision, undefined, 'done');
  assert.equal(ctx.items.W1.run.rework, 1);
}
