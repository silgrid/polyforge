import assert from 'node:assert/strict';
import { landed, next, ordered, session } from '../../lib/inspect.mjs';

export default function check(ctx) {
  const { events } = ctx;
  const leases = events.filter(e => ['acquired', 'released'].includes(e.kind));
  const first = leases[0].wi;
  const second = first === 'W1' ? 'W2' : 'W1';
  assert.deepEqual(leases.map(e => [e.kind, e.wi]), [
    ['acquired', first], ['released', first], ['acquired', second], ['released', second],
    ['acquired', second], ['released', second],
  ]);
  const overlap = events.slice(0, events.indexOf(leases[1]));
  assert.ok(overlap.some(e => e.kind === 'run.opened' && e.wi === second));
  for (const wi of [first, second]) {
    const ids = ctx.items[wi].ledger.filter(e => e.kind === 'step.started' || e.kind === 'tool.started').map(e => e.step ?? e.tool);
    const [a, ...tools] = ordered(ctx, ids, 'done', wi);
    assert.equal(a.step, 'a');
    next(session(ctx, a, { wi }).decision, 'sync');
    assert.equal(ctx.items[wi].run.rework, 0);
    if (wi === second) {
      assert.deepEqual(ids.slice(1), ['sync', 'publish', 'merge', 'sync', 'publish', 'merge']);
      const [moved] = tools.splice(2, 1);
      assert.equal(moved.end.result.status, 'base-moved');
      next(moved.decisions[0], 'sync');
    } else assert.equal(tools.length, 3);
    assert.deepEqual(tools.slice(-3).map(t => t.tool), ['sync', 'publish', 'merge']);
    landed(ctx, wi, tools);
  }
  assert.notEqual(ctx.run(first).head(), ctx.run(second).head());
}
