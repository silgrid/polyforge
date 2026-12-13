import assert from 'node:assert/strict';
import { next, ordered, owner, session } from '../../lib/inspect.mjs';
import world from './world.json' with { type: 'json' };

export default function check(ctx) {
  const [a, b, c] = ordered(ctx, ['a', 'b', 'c']);
  next(session(ctx, a).decision, 'b');
  const { decision, proof } = session(ctx, b, { label: 'check', exit: 1 });
  next(decision, undefined, 'park');
  const reply = owner(ctx, b.end.seq, world.answer);
  const allow = b.decisions[1];
  next(allow, 'c');
  assert.ok(decision.seq <= reply.seq && reply.seq < allow.seq && allow.seq < c.seq);
  ctx.ledger('W1').decision({ seq: allow.seq, perOwner: reply.id }).cites([proof.id]);
  next(session(ctx, c).decision, undefined, 'done');
}
