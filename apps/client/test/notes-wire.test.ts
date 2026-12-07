// The 「待确认」 wire: rows that do not read are left out, a failed host is a reason, a decision is checked before it
// leaves (a disagreement says why, a deferral names exactly one target), the host's answer is read strictly.
import assert from 'node:assert/strict';
import test from 'node:test';
import { noteDecision, noteList, noteResolveBody, noteResolved } from '../src/shared/notes-wire.ts';

const row = { profile: 'public', id: 'win_a', wi: 'wi_A1', slug: 'p#1', goal: 'g', ticketStatus: 'wrapped', kind: 'decision', title: 't',
  body: '', evidence: '', step: 'build', round: 1, notedAt: '2026-12-07T09:00:00Z', state: 'pending' };

test('noteList keeps the rows that read and names a failed host', () => {
  assert.deepEqual(noteList({ notes: [row, { ...row, id: 'nope' }, { ...row, kind: 'guess' }] }), { notes: [row] });
  assert.deepEqual(noteList({ unconfigured: true, notes: [] }), { notes: [], unconfigured: true });
  assert.equal(noteList({ notes: [], error: '无法读取待确认的运行记录。' }).notes, null);
  const partial = noteList({ notes: [row], reason: 'AIHub b：pf 返回 CORE-503：down。', detail: 'x' });
  assert.equal(partial.reason, 'AIHub b：pf 返回 CORE-503：down。');
  assert.equal(partial.notes?.length, 1);
});

test('noteDecision checks a decision before it leaves', () => {
  assert.deepEqual(noteDecision({ decision: 'agree', reason: ' ok ' }), { decision: 'agree', reason: 'ok' });
  assert.throws(() => noteDecision({ decision: 'disagree', reason: ' ' }), /理由/);
  assert.throws(() => noteDecision({ decision: 'defer' }), /二选一/);
  assert.throws(() => noteDecision({ decision: 'defer', deferMilestone: 'm', deferWi: 'p#2' }), /二选一/);
  assert.deepEqual(noteDecision({ decision: 'defer', deferWi: 'p#2' }), { decision: 'defer', deferWi: 'p#2' });
  assert.throws(() => noteDecision({ decision: 'maybe' }), /处理方式/);
  assert.deepEqual(noteResolveBody('public', 'win_a', { decision: 'defer', deferMilestone: ' rc.3 ', reason: '' }),
    { profile: 'public', note: 'win_a', decision: 'defer', deferMilestone: 'rc.3' });
});

test('noteResolved reads the host answer strictly', () => {
  assert.deepEqual(noteResolved({ ok: true, note: { id: 'win_a', state: 'agreed', resolvedBasis: 'admin' } }), { kind: 'done', state: 'agreed' });
  assert.equal(noteResolved({ ok: true, note: { id: 'x', state: 'agreed' } }), null);
  assert.equal(noteResolved({ ok: false }), null);
});
