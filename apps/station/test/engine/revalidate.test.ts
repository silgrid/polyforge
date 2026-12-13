import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Guard, Slots } from '@polyforge/execution';
import { PfError } from '@polyforge/kernel';
import { revalidation } from '../../src/engine/revalidate.ts';

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'recheck-'));
  const root = join(dir, 'capsules');
  const slots = new Slots({ job: 1, task: 1, heavy: 1 });
  const guard = new Guard({ root, slots, hub: 'local', bus: { publish() {} }, stepTimeoutMs: 60000,
    stop: async () => {}, message: async () => undefined, pendingwrites: { enqueue: async () => {} } });
  t.after(async () => { await guard.close(); rmSync(dir, { recursive: true, force: true }); });
  const claims = new Set<string>();
  const answers = new Map<string, boolean | Error>();
  const check = revalidation({ root, guard, log() {},
    claims: { sessionID: wi => claims.has(wi) ? wi : undefined, forget: wi => { claims.delete(wi); } },
    async verify(wi) {
      const answer = answers.get(wi);
      if (answer instanceof Error) throw answer;
      return { matches: answer ?? true };
    },
  });
  async function open(wi: string) {
    claims.add(wi);
    mkdirSync(join(dir, 'git', `${wi}.git`), { recursive: true });
    slots.tryAcquire('job', `local/${wi}`);
    await guard.open(wi, { project: 'project', header: { lane: 'lane', steps: [] } }, {});
  }
  return { root, dir, slots, guard, claims, answers, check, open };
}

test('only a typed missing ticket is gone; an outage does not mask another release', async t => {
  const { root, dir, slots, guard, claims, answers, check, open } = await fixture(t);
  await open('wi_missing');
  await open('wi_keep');
  answers.set('wi_missing', new PfError('CORE-404', 'work item wi_missing'));
  answers.set('wi_keep', new PfError('AUTH-401', 'not registered'));
  await assert.rejects(check.verify(['wi_keep', 'wi_missing']), /AUTH-401/);
  assert.deepEqual(guard.list().map(r => r.wi), ['wi_keep']);
  assert.deepEqual([...claims], ['wi_keep']);
  assert.ok(slots.tryAcquire('job', 'local/next'));
  assert.ok(!existsSync(join(root, 'wi_missing')));
  assert.ok(readdirSync(root).some(name => name.startsWith('wi_missing.quarantined.')));
  assert.ok(readdirSync(join(dir, 'git')).some(name => name.startsWith('wi_missing.git.quarantined.')));
  const released = check.released('wi_missing');
  assert.equal(released.known, true);
  assert.equal(released.last_seq, 2);
  assert.equal(released.events?.[0].kind, 'work_item_gone');
  assert.deepEqual(check.released('wi_missing', 2).events, []);
  for (const error of [new Error('CORE-404'), new PfError('CORE-503', 'unavailable'), new PfError('AUTH-403', 'refused')]) {
    answers.set('wi_keep', error);
    await assert.rejects(check.verify(['wi_keep']), error);
    assert.equal(check.released('wi_keep').known, false);
    assert.equal(guard.get('wi_keep').status, 'active');
  }
  answers.clear();
  assert.equal(await check.verify(['wi_keep']), 0);
});

test('loss of a session is not reported as a missing ticket', async t => {
  const { check, open, guard, answers } = await fixture(t);
  await open('wi_changed');
  answers.set('wi_changed', false);
  assert.equal(await check.verify(['wi_changed']), 1);
  assert.equal(check.released('wi_changed').events?.[0].kind, 'session_released');
  assert.deepEqual(guard.list(), []);
});
