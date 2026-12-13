// `pf file note list` against a fake station: the list follows every page into one document (--json keeps every
// note's stamps), groups by work item for people, and refuses mixed filters before the wire; nothing concludes a note.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { noIndex, runPf, scratch, startStation } from './helpers.ts';

const note = (id: string, wi: string, extra: Record<string, unknown> = {}) => ({
  id, work_item_id: wi, slug: 'polyforge#' + wi.slice(-1), kind: 'decision', title: 'title ' + id, body: '', evidence: '', step: 'build', round: 1,
  spawn: 1, machine_id: 'm', noted_at: '2026-12-07T09:00:00Z', created_at: '2026-12-07T09:00:01Z', state: 'follow_up', ...extra,
});
const ticket = (wi: string) => ({ id: wi, slug: 'polyforge#' + wi.slice(-1), goal: 'goal ' + wi, status: 'wrapped', reporter: 'u' });

test('file note list: every page, one document; the human face groups by work item', { timeout: 20_000 }, async () => {
  const sc = await scratch();
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/notes?milestone=rc.2&project=polyforge&state=follow_up': {
      status: 200, body: JSON.stringify({ notes: [note('win_1', 'wi_1')], tickets: [ticket('wi_1')], next_cursor: 'win_1' }),
    },
    'GET /aihub/api/v1/notes?after=win_1&milestone=rc.2&project=polyforge&state=follow_up': {
      status: 200, body: JSON.stringify({ notes: [note('win_2', 'wi_2', { marked_at: '2026-12-07T10:00:00Z' }), note('win_3', 'wi_1')], tickets: [ticket('wi_2'), ticket('wi_1')] }),
    },
  });
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    const args = ['file', 'note', 'list', '--project', 'polyforge', '--milestone', 'rc.2', '--state', 'follow_up'];
    const r = await runPf(args, env);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, 'polyforge#1 [wrapped] goal wi_1\n  win_1  decision  follow_up  title win_1\n  win_3  decision  follow_up  title win_3\n' +
      'polyforge#2 [wrapped] goal wi_2\n  win_2  decision  follow_up  title win_2\n');
    const j = await runPf(['--json', ...args], env);
    assert.equal(j.code, 0, j.stderr);
    const doc = JSON.parse(j.stdout);
    assert.deepEqual(doc.notes.map((n: { id: string }) => n.id), ['win_1', 'win_2', 'win_3']);
    assert.equal(doc.tickets.length, 2);
    assert.equal(doc.notes[1].marked_at, '2026-12-07T10:00:00Z');
    assert.equal(doc.notes[0].noted_at, '2026-12-07T09:00:00Z');
    assert.equal(doc.next_cursor, undefined);
    st.seen.length = 0;
    for (const bad of [['file', 'note', 'list', '--unresolved'], ['file', 'note', 'list', '--related'], ['file', 'note', 'list', 'polyforge#1', '--state', 'open'],
      ['file', 'note', 'zap'], ['file', 'note', 'resolve', 'win_1', '--agree']]) {
      assert.equal((await runPf(bad, env)).code, 1, bad.join(' '));
    }
    assert.equal(st.seen.filter((s) => s.path.startsWith('/aihub/')).length, 0);
  } finally {
    await st.close();
    sc.cleanup();
  }
});
