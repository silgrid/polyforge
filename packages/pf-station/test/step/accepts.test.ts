// The owner's release of a set of reds holds for the whole work item: a step hands off on the owner's word with
// --accepts naming the result files; a later step may cite that same message for exactly the same reds, and the
// station refuses any other set so the step asks again.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as capsule from '@polyforge/pf-core/capsule';
import * as stepcall from '@polyforge/pf-engine/stepcall';
import { Fixture, T, c4Body, writeLane } from './fixtures.ts';

const lane = `max_rewinds: 2
steps:
  - id: build
  - id: verification
    gate: true
    waivable: true
    on_fail: { target: build }
`;

const released = '2026-12-07T15:40:00.000000001Z';

function fixture(wi: string): Fixture {
  const f = new Fixture(wi);
  writeLane(join(f.capDir, capsule.DirWorkflows), 'develop', lane);
  return f;
}

function write(f: Fixture, rel: string, doc: unknown): void {
  const p = join(f.capDir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(doc));
}

/** build's close: two base reds no triage explained (whole commands), the owner releases them. */
async function buildReleases(f: Fixture): Promise<void> {
  write(f, 'artifacts/build/fast-checks/app.json', { verdict: 'fail', details: { repo: 'app', reds: [
    { command: 'mypy', unit: 'mypy', kind: 'command', class: 'undetermined' },
    { command: 'gofmt', unit: 'gofmt', kind: 'command', class: 'undetermined' },
  ] } });
  f.as('build', 1);
  await f.ownerSays('build', released, '放行这两项基线红');
  const a = await f.call('handoff', { status: 'done', body: c4Body(), per_owner: released, accepts: ['artifacts/build/fast-checks/app.json'] });
  assert.equal(a.code, 200, a.body);
}

/** verification's result: the given checks red, one more check green. */
function verifyResult(f: Fixture, red: string[]): void {
  write(f, 'artifacts/verify/result.json', { verdict: 'fail', details: { checks: [
    ...red.map(id => ({ id, status: 'fail' })), { id: 'app:unit-run:u1', status: 'pass' },
  ] } });
}

test('TestAcceptedRedsHoldForALaterStep', T, async (t) => {
  const f = fixture('wi_acc1');
  t.after(() => f.cleanup());
  await buildReleases(f);
  const recs = await stepcall.readAcceptedReds(f.capDir);
  assert.deepEqual(recs.map(r => [r.step, r.per_owner, r.reds.map(stepcall.redText)]), [['build', released, ['app:gofmt', 'app:mypy']]]);

  verifyResult(f, ['app:mypy', 'app:gofmt']);
  f.as('verification', 2);
  const a = await f.call('handoff', { status: 'waive', body: c4Body(), per_owner: released, reason: 'the base reds the owner released at build',
    accepts: ['artifacts/verify/result.json'] });
  assert.equal(a.code, 200, a.body);
  const h = stepcall.handoffOf(await f.ledger(), 'verification', 2)?.handoff;
  assert.deepEqual([h?.status, h?.per_owner, h?.accepted_from, h?.accepts], ['waive', released, 'build', ['artifacts/verify/result.json']]);
  assert.ok(f.handoffDoc().includes('放行这两项基线红'), 'the section quotes the owner words it rests on');
  assert.equal((await stepcall.readAcceptedReds(f.capDir)).length, 1, 'citing a release records no new one');
  const ws = stepcall.waivers(await f.ledger(), await capsule.readAsks(f.capDir));
  assert.deepEqual(ws.map(w => [w.gate, w.owner_message_at, w.accepted_from]), [['verification', released, 'build']]);
  const rs = stepcall.releases(await stepcall.readAcceptedReds(f.capDir), await capsule.readAsks(f.capDir));
  assert.deepEqual(rs.map(r => [r.step, r.owner_words, r.owner_by, r.owner_message_at]), [['build', '放行这两项基线红', 'owner', released]]);
});

test('TestAcceptedRedsRefuseAnotherSet', T, async (t) => {
  const f = fixture('wi_acc2');
  t.after(() => f.cleanup());
  await buildReleases(f);
  f.as('verification', 2);
  for (const [red, words] of [
    [['app:mypy', 'app:gofmt', 'app:eslint'], 'not released: app:eslint'],
    [['app:mypy'], 'released but no longer red: app:gofmt'],
  ] as const) {
    verifyResult(f, [...red]);
    const a = await f.call('handoff', { status: 'waive', body: c4Body(), per_owner: released, accepts: ['artifacts/verify/result.json'] });
    assert.equal(a.code, 400, a.body);
    for (const w of [words, `released at ${released} (step build)`, 'blocked --park approval']) assert.ok(a.body.includes(w), `${w}: ${a.body}`);
  }
  // without --accepts another step's message stands for nothing
  verifyResult(f, ['app:mypy', 'app:gofmt']);
  const bare = await f.call('handoff', { status: 'waive', body: c4Body(), per_owner: released });
  assert.equal(bare.code, 400, bare.body);
  assert.ok(bare.body.includes('names no owner message to step verification'), bare.body);
});

test('TestAcceptsGoesWithTheOwnersWordOnDoneOrWaive', T, async (t) => {
  const f = fixture('wi_acc3');
  t.after(() => f.cleanup());
  verifyResult(f, ['app:mypy']);
  f.as('verification', 1);
  for (const [args, words] of [
    [{ status: 'done' }, "--accepts records the owner's release"],
    [{ status: 'fail', per_owner: released }, '--accepts belongs to done or waive'],
  ] as const) {
    const a = await f.call('handoff', { ...args, body: c4Body(), accepts: ['artifacts/verify/result.json'] });
    assert.equal(a.code, 400, a.body);
    assert.ok(a.body.includes(words), `${words}: ${a.body}`);
  }
  write(f, 'artifacts/verify/green.json', { verdict: 'pass', details: { checks: [{ id: 'app:mypy', status: 'pass' }] } });
  await f.ownerSays('verification', released, 'ok');
  const none = await f.call('handoff', { status: 'waive', body: c4Body(), per_owner: released, accepts: ['artifacts/verify/green.json'] });
  assert.equal(none.code, 400, none.body);
  assert.ok(none.body.includes('--accepts names no red'), none.body);
});
