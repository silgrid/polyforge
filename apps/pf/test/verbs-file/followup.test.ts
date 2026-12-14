// followup.test.ts — `pf file followup` in-process against a fake station: the list (unclaimed by default, the filters
// on the query, AIHub's answer as is under --json, the next cursor named), add/claim/dismiss send what the flags say;
// an AIHub without the routes is named; refused inside a workflow step.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { noIndex, runPf, scratch, startStation, type Seen } from './helpers.ts';

const T = { timeout: 20_000 };

const item = (o: Record<string, unknown> = {}) => ({
  id: 'fu_1', project: 'polyforge', fp: 'retry-budget-is-not-logged', title: 'retry budget is not logged', severity: 'unrated',
  state: 'unclaimed', occurrences: 2, sources: [
    { work_item_id: 'wi_a', slug: 'polyforge#41', created_at: '2026-12-07T08:00:00Z' },
    { work_item_id: 'wi_b', slug: 'polyforge#42', step: 'wrap', created_at: '2026-12-07T09:00:00Z' },
  ], created_by: 'usr_a', created_at: '2026-12-07T08:00:00Z', updated_at: '2026-12-07T09:00:00Z', ...o,
});

test('file followup list: unclaimed by default, the filters on the query, --json as is, the next cursor', T, async () => {
  const sc = await scratch();
  const page = JSON.stringify({ followups: [item({ area: 'core' })], total: 3, next: 'fu_1' });
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/followups?limit=50&project=polyforge&state=unclaimed': { status: 200, body: page },
    'GET /aihub/api/v1/followups?after=fu_1&area=web&limit=2&project=polyforge&source=polyforge%2341&state=all': { status: 200, body: JSON.stringify({ followups: [], total: 0 }) },
  });
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    const r = await runPf(['file', 'followup', 'list', '--project', 'polyforge'], env);
    assert.equal(r.code, 0, r.stderr);
    const lines = r.stdout.split('\n');
    assert.match(lines[0]!, /^ID +STATE +AREA +SEVERITY +SEEN +SOURCE +CLAIM +TITLE$/);
    assert.match(lines[2]!, /^fu_1 +unclaimed +core +unrated +2 +polyforge#41 \+1 +- +retry budget is not logged$/);
    assert.deepEqual(lines.slice(3), ['', '1 of 3', 'next: --after fu_1', '']);
    assert.deepEqual(await runPf(['--json', 'file', 'followup', 'list', '--project', 'polyforge'], env), { code: 0, stdout: page + '\n', stderr: '' });
    const f = await runPf(['file', 'followup', 'list', '--project', 'polyforge', '--state', 'all', '--area', 'web', '--source', 'polyforge#41', '--limit', '2', '--after', 'fu_1'], env);
    assert.deepEqual(f, { code: 0, stdout: 'no follow-up\n', stderr: '' });
    assert.deepEqual(await runPf(['file', 'followup', 'list'], env), { code: 1, stdout: '', stderr: 'pf: file followup list: --project is required\n' });
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('file followup add, claim, dismiss: the bodies the flags say, the record rendered', T, async () => {
  const sc = await scratch();
  const bodies: Record<string, unknown>[] = [];
  const keep = (answer: string) => (s: Seen) => {
    bodies.push(JSON.parse(s.body));
    return { status: 200, body: answer };
  };
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'POST /aihub/api/v1/followups': keep(JSON.stringify({ followup: item(), created: false, linked: true })),
    'POST /aihub/api/v1/followups/fu_1/claim': keep(JSON.stringify(item({ state: 'claimed', claim_wi: 'wi_c', claim_slug: 'polyforge#50' }))),
    'POST /aihub/api/v1/followups/fu_1/dismiss': keep(JSON.stringify(item({ state: 'dismissed', reason: 'the table is generated' }))),
  });
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    const a = await runPf(['file', 'followup', 'add', 'polyforge#42', '--title', 'retry budget is not logged', '--area', 'core', '--severity', 'P2', '--note', 'win_9', '--body', '-'], env, { stdin: 'seen twice' });
    assert.equal(a.code, 0, a.stderr);
    assert.equal(a.stdout.split('\n')[0], 'already in the ledger: added this work item as a source');
    assert.match(a.stdout, /^ {2}source polyforge#42 \(step wrap\)$/m);
    const c = await runPf(['file', 'followup', 'claim', 'fu_1', '--ticket', 'polyforge#50'], env);
    assert.equal(c.code, 0, c.stderr);
    assert.match(c.stdout, /^ {2}claimed by polyforge#50$/m);
    const d = await runPf(['file', 'followup', 'dismiss', 'fu_1', '--reason', 'the table is generated'], env);
    assert.match(d.stdout, /^ {2}dismissed: the table is generated$/m);
    assert.deepEqual(bodies, [
      { work_item: 'polyforge#42', title: 'retry budget is not logged', body: 'seen twice', area: 'core', severity: 'P2', note_id: 'win_9' },
      { work_item: 'polyforge#50' },
      { reason: 'the table is generated' },
    ]);
    assert.deepEqual(await runPf(['file', 'followup', 'dismiss', 'fu_1'], env), { code: 1, stdout: '', stderr: 'pf: file followup dismiss: --reason is required\n' });
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('file followup: an AIHub without the routes is named; refused inside a step', T, async () => {
  const sc = await scratch();
  const st = await startStation(sc.dir, { 'GET /profiles': noIndex });
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    const old = await runPf(['file', 'followup', 'list', '--project', 'polyforge'], env);
    assert.equal(old.code, 1);
    assert.equal(old.stderr, 'pf: HTTP-404: file followup list: this AIHub has no follow-up ledger (its route answered 404: it predates it) — upgrade the AIHub\n');
    st.seen.length = 0;
    const step = { ...env, PF_WI_ID: 'wi_st', PF_DAEMON_ID: 'm-test', PF_STEP_TOKEN: 'tok' };
    const s = await runPf(['file', 'followup', 'list', '--project', 'polyforge'], step);
    assert.equal(s.code, 1);
    assert.match(s.stderr, /DAEMON-403: pf file refused inside a workflow step/);
    assert.deepEqual(st.seen.filter((x) => x.path.includes('/aihub/')), []);
  } finally {
    await st.close();
    sc.cleanup();
  }
});
