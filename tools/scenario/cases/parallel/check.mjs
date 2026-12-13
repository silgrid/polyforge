import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { landed, next, one, ordered, session } from '../../lib/inspect.mjs';

function parents(repo, head) {
  return execFileSync('git', ['log', '-1', '--format=%P', head], {
    cwd: repo, encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' },
  }).trim().split(' ');
}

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
    const { ledger, checks, run, repo } = ctx.items[wi];
    assert.equal(run.rework, 0);
    const ids = ledger.filter(e => e.kind === 'step.started' || e.kind === 'tool.started').map(e => e.step ?? e.tool);
    const pending = ordered(ctx, ids, 'done', wi);
    const tools = [];
    function verify() {
      const start = pending.shift();
      assert.equal(start?.step, 'a');
      const { proof, handoff } = session(ctx, start, { wi });
      assert.ok(proof.heads[repo].clean && handoff.heads[repo].clean);
      next(one(start.decisions), 'sync');
      return proof;
    }
    let proof = verify();
    function take(tool, status, target) {
      const start = pending.shift();
      assert.equal(start?.tool, tool);
      const { end } = start;
      assert.equal(end.kind, 'tool.done');
      assert.ok(!end.cause);
      const result = one(end.result.repos);
      assert.equal(result.status, status);
      assert.equal(end.result.status, status);
      assert.ok(result.base && result.head);
      const decision = one(start.decisions);
      next(decision, target, target ? 'next' : 'done');
      ctx.ledger(wi).decision({ seq: decision.seq }).cites([proof.id]);
      if (status !== 'base-moved') tools.push(start);
      return result;
    }
    for (const moved of wi === second ? [true, false] : [false]) {
      // A sync merge invalidates the previous proof. Only that change permits a new session.
      if (wi === second && pending[0]?.end.result?.status === 'merged') {
        const seq = pending[0].end.seq;
        const changed = take('sync', 'merged', 'a');
        assert.notEqual(changed.head, proof.head);
        assert.deepEqual(parents(ctx.repo, changed.head), [proof.head, changed.base]);
        const stale = checks.find(c => c.seq === seq && c.step === 'a');
        assert.deepEqual(stale?.rows, [{ owe: 'evidence:a', status: 'stale' }]);
        const lease = moved ? 2 : 4;
        const interval = events.slice(events.indexOf(leases[lease]), events.indexOf(leases[lease + 1]));
        const checked = interval.filter(e => e.kind === 'check' && e.wi === wi && e.step === 'a').map(e => e.seq);
        assert.ok(checked.includes(seq) && checked.indexOf(pending[0]?.end.seq) > checked.indexOf(seq));
        proof = verify();
        assert.equal(proof.head, changed.head);
        assert.equal(pending[0]?.end.result?.repos[0].base, changed.base);
      }
      const sync = take('sync', 'ff', 'publish');
      const published = take('publish', 'published', 'merge');
      const merge = take('merge', moved ? 'base-moved' : 'merged', moved ? 'sync' : undefined);
      for (const result of [sync, published, merge]) {
        assert.equal(result.head, proof.head);
        assert.equal(result.base, sync.base);
      }
      if (moved) assert.ok(!merge.commit);
      else assert.deepEqual(parents(ctx.repo, merge.commit), [sync.base, proof.head]);
    }
    assert.equal(pending.length, 0);
    landed(ctx, wi, tools);
  }
  assert.notEqual(ctx.run(first).head(), ctx.run(second).head());
}
