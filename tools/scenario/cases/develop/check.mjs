import assert from 'node:assert/strict';
import { landed, next, ordered, session } from '../../lib/inspect.mjs';

export default function check(ctx) {
  const [build, review, sync, verify, publish, merge] = ordered(ctx,
    ['build', 'review', 'sync', 'verify', 'publish', 'merge']);
  next(session(ctx, build, { label: 'fast' }).decision, 'review');
  const verdict = session(ctx, review, { label: null });
  assert.equal(verdict.handoff.header.verdict, 'merge');
  next(verdict.decision, 'sync');
  assert.equal(verify.end.kind, 'tool.done');
  assert.equal(verify.end.tool, 'script');
  assert.ok(!verify.end.cause, `verify script failed: ${verify.end.cause}`);
  assert.equal(verify.end.result?.status, 'done');
  assert.ok(!ctx.items.W1.dispatches.some(d => d.step === 'verify' || d.step === 'diagnose'));
  const verifyCheck = ctx.items.W1.checks.find(c => c.seq === verify.end.seq && c.step === 'verify');
  assert.ok(verifyCheck, 'no check after verify script');
  for (const row of verifyCheck.rows) assert.equal(row.status, 'ok');
  const proof = ctx.evidence('W1', { label: 'plan-light', step: 'verify', exit: 0, head: ctx.run('W1').head() }).one();
  assert.ok(!proof.synthetic);
  next(verify.decisions[0], 'publish');
  landed(ctx, 'W1', [sync, publish, merge]);
  ctx.run('W1').status('done');
  next(merge.decisions.at(-1), undefined, 'done');
  ctx.followups('W1', { title: 'develop scenario follow-up' }).one();
}
