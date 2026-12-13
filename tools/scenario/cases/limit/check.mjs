import assert from 'node:assert/strict';
import { next, ordered, owner, session } from '../../lib/inspect.mjs';

export default function check(ctx) {
  const starts = ordered(ctx, ['a', 'b', 'a', 'b', 'a', 'b'], 'needs_owner');
  for (const start of starts) {
    if (start.step === 'a') next(session(ctx, start).decision, 'b');
    else next(session(ctx, start, { label: 'check', exit: 1 }).decision, 'a', 'rework');
  }
  const { run, ledger } = ctx.items.W1;
  assert.equal(run.rework, 2);
  assert.equal(ledger.at(-1).rework, 'a');
  owner(ctx, ledger.at(-1).seq);
}
