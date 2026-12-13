import assert from 'node:assert/strict';
import { landed, next, ordered, session } from '../../lib/inspect.mjs';

export default function check(ctx) {
  const [build, review, sync, verify, publish, merge, wrap] = ordered(ctx,
    ['build', 'review', 'sync', 'verify', 'publish', 'merge', 'wrap']);
  next(session(ctx, build, { label: 'fast' }).decision, 'review');
  const verdict = session(ctx, review, { label: null });
  assert.equal(verdict.handoff.header.verdict, 'merge');
  next(verdict.decision, 'sync');
  const verified = session(ctx, verify, { label: 'plan-light' });
  assert.equal(verified.proof.head, ctx.run('W1').head());
  next(verified.decision, 'publish');
  landed(ctx, 'W1', [sync, publish, merge]);
  next(session(ctx, wrap, { label: null }).decision, undefined, 'done');
}
