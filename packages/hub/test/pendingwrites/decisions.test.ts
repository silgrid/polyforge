import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decisionWrites } from '../../src/pendingwrites/index.ts';

test('decision comments replay per ticket, including a lost reply and a fresh executor', async t => {
  const root = mkdtempSync(join(tmpdir(), 'decisions-'));
  t.after(() => rmSync(root, { recursive: true }));
  const threads = new Map<string, { body: string }[]>();
  let online = false, lost = true, reads = 0;
  const client = {
    async getWorkItemRaw(wi: string) {
      reads++;
      if (!online) throw new Error('offline');
      return Buffer.from(JSON.stringify({ comments: threads.get(wi) ?? [] }));
    },
    async addComment(wi: string, comment: { body: string }) {
      threads.set(wi, [...threads.get(wi) ?? [], comment]);
      if (lost) { lost = false; throw new Error('reply lost'); }
      return null;
    },
  };
  const op = { wi: 'a', step: 'probe', round: 2, ledgerSeq: 5,
    decision: { kind: 'decision', action: 'next', target: 'finish', why: 'checked', evidence: ['e1'], perOwner: 'm1' } };
  const queue = decisionWrites(root, client);
  await assert.rejects(queue.enqueue(op), /offline/);
  online = true;
  await assert.rejects(queue.enqueue(op), /reply lost/);
  const restarted = decisionWrites(root, client);
  await Promise.all([restarted.enqueue(op), restarted.enqueue(op), restarted.enqueue({ ...op, wi: 'b' })]);
  assert.equal(threads.get('a')?.length, 1);
  assert.equal(threads.get('b')?.length, 1);
  const before = reads;
  await decisionWrites(root, client).enqueue(op);
  assert.equal(reads, before);
  await restarted.enqueue({ ...op, ledgerSeq: 50 });
  assert.equal(threads.get('a')?.length, 2);
  for (const value of ['ledgerSeq=5', 'probe@2', 'next', 'finish', 'checked', 'e1', 'm1']) {
    assert.ok(threads.get('a')![0].body.includes(value));
  }
});
