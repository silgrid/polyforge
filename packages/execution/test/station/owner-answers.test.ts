import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { consumeOwnerAnswer, ownerAnswerPath, ownerAnswers, pendingOwnerAnswers, recordOwnerAnswer } from '../../src/index.ts';

function readFormalLog(root: string, wi: string) {
  const file = ownerAnswerPath(root, wi);
  if (!existsSync(file)) return { written: [] as Array<Record<string, unknown>>, consumed: [] as string[] };
  const rows = readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
  return {
    written: rows.filter(row => typeof row.id === 'string'),
    consumed: rows.flatMap(row => typeof row.consumed === 'string' ? [row.consumed] : []),
  };
}

test('replaying the same answer id writes once and consuming appends one consumed row', t => {
  const root = mkdtempSync(join(tmpdir(), 'owner-answers-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const base = { id: 'reply:q-1', wi: 'wi_1', project: 'demo', text: 'yes', at: '2026-12-31T00:00:00.000Z' };
  assert.equal(recordOwnerAnswer(root, 'wi_1', base), true);
  assert.equal(recordOwnerAnswer(root, 'wi_1', base), false);

  const afterRecord = readFormalLog(root, 'wi_1');
  assert.deepEqual(afterRecord.written.map(row => row.id), ['reply:q-1']);
  assert.deepEqual(afterRecord.consumed, []);
  assert.deepEqual(pendingOwnerAnswers(root, 'wi_1').map(row => row.id), ['reply:q-1']);

  assert.equal(consumeOwnerAnswer(root, 'wi_1', 'missing'), false);
  assert.equal(consumeOwnerAnswer(root, 'wi_1', 'reply:q-1'), true);
  assert.equal(consumeOwnerAnswer(root, 'wi_1', 'reply:q-1'), false);

  const afterConsume = readFormalLog(root, 'wi_1');
  assert.deepEqual(afterConsume.written.map(row => row.id), ['reply:q-1']);
  assert.deepEqual(afterConsume.consumed, ['reply:q-1']);
  assert.deepEqual(pendingOwnerAnswers(root, 'wi_1'), []);
  assert.deepEqual(ownerAnswers(root, 'wi_1').map(row => [row.id, row.state]), [['reply:q-1', 'consumed']]);
});
