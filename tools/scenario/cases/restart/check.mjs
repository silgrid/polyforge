import assert from 'node:assert/strict';
import { landed, ordered, session } from '../../lib/inspect.mjs';

export default function check(ctx) {
  const killed = ctx.events.filter(e => e.signal === 'SIGKILL');
  assert.deepEqual(killed.map(e => e.point), ['session', 'merge']);
  const { ledger } = ctx.items.W1;
  const ids = ledger.filter(e => e.kind === 'step.started' || e.kind === 'tool.started').map(e => e.step ?? e.tool);
  const [first, retry, sync, publish, merge, ...rest] = ordered(ctx, ids);
  assert.deepEqual(ids.slice(0, 5), ['a', 'a', 'sync', 'publish', 'merge']);
  assert.match(ids.slice(5).join(' '), /^(sync (publish )?)?merge$/);
  assert.equal(first.end.kind, 'step.ended');
  assert.equal(first.end.cause, 'station_restart');
  assert.equal(merge.end.cause, 'station_restart');
  assert.deepEqual(killed.map(e => e.seq), [first.seq, merge.seq]);
  session(ctx, retry);
  landed(ctx, 'W1', [sync, publish, ...rest]);
}
