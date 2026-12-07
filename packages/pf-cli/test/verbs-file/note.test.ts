// `pf file note list|resolve` against a fake station: the list follows every page into one document (--json keeps
// every note's stamps), groups by work item for people, and refuses mixed filters before the wire; resolve sends
// agree or a deferral to exactly one target and prints the role it was made as.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { noIndex, runPf, scratch, startStation } from './helpers.ts';

const note = (id: string, wi: string, extra: Record<string, unknown> = {}) => ({
  id, work_item_id: wi, slug: 'polyforge#' + wi.slice(-1), kind: 'decision', title: 'title ' + id, body: '', evidence: '', step: 'build', round: 1,
  spawn: 1, machine_id: 'm', noted_at: '2026-12-07T09:00:00Z', created_at: '2026-12-07T09:00:01Z', state: 'pending', ...extra,
});
const ticket = (wi: string) => ({ id: wi, slug: 'polyforge#' + wi.slice(-1), goal: 'goal ' + wi, status: 'wrapped', reporter: 'u' });

test('file note list: every page, one document; the human face groups by work item', { timeout: 20_000 }, async () => {
  const sc = scratch();
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/notes?milestone=rc.2&project=polyforge&related=1&state=unresolved': {
      status: 200, body: JSON.stringify({ notes: [note('win_1', 'wi_1')], tickets: [ticket('wi_1')], next_cursor: 'win_1' }),
    },
    'GET /aihub/api/v1/notes?after=win_1&milestone=rc.2&project=polyforge&related=1&state=unresolved': {
      status: 200, body: JSON.stringify({ notes: [note('win_2', 'wi_2', { marked_at: '2026-12-07T10:00:00Z' }), note('win_3', 'wi_1')], tickets: [ticket('wi_2'), ticket('wi_1')] }),
    },
  });
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    const args = ['file', 'note', 'list', '--project', 'polyforge', '--milestone', 'rc.2', '--unresolved', '--related'];
    const r = await runPf(args, env);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, 'polyforge#1 [wrapped] goal wi_1\n  win_1  decision  pending  title win_1\n  win_3  decision  pending  title win_3\n' +
      'polyforge#2 [wrapped] goal wi_2\n  win_2  decision  pending  title win_2\n');
    const j = await runPf(['--json', ...args], env);
    assert.equal(j.code, 0, j.stderr);
    const doc = JSON.parse(j.stdout);
    assert.deepEqual(doc.notes.map((n: { id: string }) => n.id), ['win_1', 'win_2', 'win_3']);
    assert.equal(doc.tickets.length, 2);
    assert.equal(doc.notes[1].marked_at, '2026-12-07T10:00:00Z');
    assert.equal(doc.notes[0].noted_at, '2026-12-07T09:00:00Z');
    assert.equal(doc.next_cursor, undefined);
    st.seen.length = 0;
    for (const bad of [['file', 'note', 'list', '--unresolved', '--state', 'open'], ['file', 'note', 'list', 'polyforge#1', '--unresolved'], ['file', 'note', 'zap']]) {
      assert.equal((await runPf(bad, env)).code, 1, bad.join(' '));
    }
    assert.equal(st.seen.filter((s) => s.path.startsWith('/aihub/')).length, 0);
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('file note resolve: agree or a deferral to exactly one target; the answer names the role', { timeout: 20_000 }, async () => {
  const sc = scratch();
  const bodies: string[] = [];
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'POST /aihub/api/v1/notes/win_1/resolve': (s) => {
      bodies.push(s.body);
      const b = JSON.parse(s.body);
      return { status: 200, body: JSON.stringify(note('win_1', 'wi_1', { state: b.decision === 'agree' ? 'agreed' : 'deferred', defer_milestone: b.defer_milestone, resolved_basis: 'maintainer' })) };
    },
  });
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    let r = await runPf(['file', 'note', 'resolve', 'win_1', '--agree', '--reason', 'fine'], env);
    assert.deepEqual(r, { code: 0, stdout: 'win_1 agreed (as maintainer)\n', stderr: '' });
    r = await runPf(['file', 'note', 'resolve', 'win_1', '--defer', '--milestone', 'rc.3'], env);
    assert.deepEqual(r, { code: 0, stdout: 'win_1 deferred to rc.3 (as maintainer)\n', stderr: '' });
    assert.deepEqual(bodies.map((b) => JSON.parse(b)), [{ decision: 'agree', reason: 'fine' }, { decision: 'defer', defer_milestone: 'rc.3' }]);
    for (const bad of [
      ['file', 'note', 'resolve', 'win_1'],
      ['file', 'note', 'resolve', 'win_1', '--agree', '--defer'],
      ['file', 'note', 'resolve', 'win_1', '--defer'],
      ['file', 'note', 'resolve', 'win_1', '--defer', '--milestone', 'm', '--wi', 'polyforge#2'],
      ['file', 'note', 'resolve', 'win_1', '--agree', '--milestone', 'm'],
    ]) {
      assert.equal((await runPf(bad, env)).code, 1, bad.join(' '));
    }
    assert.equal(bodies.length, 2);
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('file note resolve --disagree: one create carries the follows_up relation and resolves_note; a retry answers the earlier follow-up', { timeout: 20_000 }, async () => {
  const sc = scratch();
  const posts: string[] = [];
  let concluded = false;
  let retried = false;
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/notes/win_1': () => ({ status: 200, body: JSON.stringify(note('win_1', 'wi_1', concluded
      ? { state: 'disagreed', followup_wi: 'wi_f', resolved_basis: 'reporter' } : { body: 'kept A', evidence: 'go test → 0' })) }),
    'POST /aihub/api/v1/work-items': (s) => {
      posts.push(s.body);
      if (retried) return { status: 409, body: JSON.stringify({ code: 'CORE-409', detail: 'run note win_1 is already disagreed with; its follow-up is wi_f', extra: { reason: 'NOTE_RESOLVED', followup_wi: 'wi_f' } }) };
      concluded = true;
      return { status: 201, body: JSON.stringify({ id: 'wi_f', slug: 'polyforge#9' }) };
    },
  });
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    let r = await runPf(['file', 'note', 'resolve', 'win_1', '--disagree', 'B is right'], env);
    assert.deepEqual(r, { code: 0, stdout: 'win_1 disagreed (as reporter): follow-up wi_f\n', stderr: '' });
    const body = JSON.parse(posts[0]!);
    assert.equal(body.project, 'polyforge');
    assert.equal(body.goal, 'polyforge#1 不同意：title win_1');
    assert.deepEqual(body.relations, [{ kind: 'follows_up', from: 'wi_1' }]);
    assert.deepEqual(body.resolves_note, { id: 'win_1', reason: 'B is right' });
    assert.match(body.content, /不同意的理由：B is right/);
    assert.match(body.content, /> kept A/);
    retried = true;
    r = await runPf(['file', 'note', 'resolve', 'win_1', '--disagree', 'B is right'], env);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /follow-up wi_f/);
    for (const bad of [['file', 'note', 'resolve', 'win_1', '--disagree', ' '], ['file', 'note', 'resolve', 'win_1', '--disagree', 'x', '--agree'],
      ['file', 'note', 'resolve', 'win_1', '--disagree', 'x', '--reason', 'y']]) {
      assert.equal((await runPf(bad, env)).code, 1, bad.join(' '));
    }
    assert.equal(posts.length, 2);
  } finally {
    await st.close();
    sc.cleanup();
  }
});
