import assert from 'node:assert/strict';
import { next, ordered, owner, session } from '../../lib/inspect.mjs';
import world from './world.json' with { type: 'json' };

export default function check(ctx) {
  const [a, b, c] = ordered(ctx, ['a', 'b', 'c']);
  next(session(ctx, a).decision, 'b');
  const { handoff, decision } = session(ctx, b);
  assert.match(handoff.body, /X/);
  next(decision, undefined, 'park');
  const reply = owner(ctx, b.end.seq, world.answer);
  assert.ok(decision.seq <= reply.seq && reply.seq < c.seq);
  next(b.decisions[1], 'c');
  assert.ok(b.decisions[1].seq > reply.seq);
  next(session(ctx, c).decision, undefined, 'done');
}
