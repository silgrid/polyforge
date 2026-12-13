// followup.test.ts — `pf file followup` in-process against a fake station: the list (unclaimed by default, the filters
// on the query, AIHub's answer as is under --json, the next cursor named), add/claim/dismiss send what the flags say;
// import-memories reads each ledger title's newest memory, reports owning rows with their state before pointer rows
// (a pointer as a source of the item it points to), and names a row it could not write; an AIHub without the routes
// is named; refused inside a workflow step.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLedger } from '@polyforge/workitem';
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

test('parseLedger: the source line and the rows, header and rule skipped, a pointer row kept stateless', T, () => {
  const body = 'source: demo#41 · no PR · 2026-11-20\n\n| fp | item | severity | state | claim | note |\n|---|---|---|---|---|---|\n' +
    '| retry-budget | F1 retry budget is not logged | non-blocking | claimed | demo#43 | |\n| flaky | F3 flaky e2e | blocking | dismissed | | slow hosts only |\n' +
    '| doc-table | doc table | unrated | | | dedupe→ mem_X |\n';
  assert.deepEqual(parseLedger(body), {
    source: 'demo#41',
    rows: [
      { fp: 'retry-budget', item: 'F1 retry budget is not logged', severity: 'non-blocking', state: 'claimed', claim: 'demo#43', note: '' },
      { fp: 'flaky', item: 'F3 flaky e2e', severity: 'blocking', state: 'dismissed', claim: '', note: 'slow hosts only' },
      { fp: 'doc-table', item: 'doc table', severity: 'unrated', state: '', claim: '', note: 'dedupe→ mem_X' },
    ],
  });
});

test('file followup import-memories: newest record per title, owning rows with their state, then pointers; failures named', T, async () => {
  const sc = await scratch();
  const browse = '/aihub/api/v1/memories/search?excerpt=120&limit=200&project=polyforge&sort=updated&tags=followup&type=doc.track';
  const ledger41 = 'source: polyforge#41 · no PR · 2026-11-20\n\n| fp | item | severity | state | claim | note |\n|---|---|---|---|---|---|\n' +
    '| retry-budget-is-not-logged | F1 retry budget is not logged | non-blocking | claimed | polyforge#43 | |\n' +
    '| flaky-e2e | F3 flaky e2e | blocking | dismissed | | slow hosts only |\n| broken-row | broken row | unrated | unclaimed | | |\n';
  const ledger42 = 'source: polyforge#42 · no PR · 2026-11-21\n\n| fp | item | severity | state | claim | note |\n|---|---|---|---|---|---|\n' +
    '| retry-budget-is-not-logged | retry budget is not logged | unrated | | | dedupe→ mem_new41 |\n';
  const posts: Record<string, unknown>[] = [];
  const decisions: string[] = [];
  const ids: Record<string, string> = { 'F1 retry budget is not logged': 'fu_1', 'F3 flaky e2e': 'fu_3', 'retry budget is not logged': 'fu_1' };
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    [`GET ${browse}`]: { status: 200, body: JSON.stringify({ items: [
      { id: 'mem_new41', title: 'follow-up ledger: polyforge#41', updated_at: '2026-11-22T00:00:00Z' },
      { id: 'mem_old41', title: 'follow-up ledger: polyforge#41', updated_at: '2026-11-20T00:00:00Z' },
      { id: 'mem_42', title: 'follow-up ledger: polyforge#42', updated_at: '2026-11-21T00:00:00Z' },
      { id: 'mem_other', title: 'a design note', updated_at: '2026-11-21T00:00:00Z' },
    ], total: 4 }) },
    'GET /aihub/api/v1/memories/mem_new41?format=content': { status: 200, body: ledger41 },
    'GET /aihub/api/v1/memories/mem_42?format=content': { status: 200, body: ledger42 },
    'POST /aihub/api/v1/followups': (s: Seen) => {
      const b = JSON.parse(s.body) as { title: string };
      posts.push(b);
      if (b.title === 'broken row') return { status: 404, body: JSON.stringify({ code: 'CORE-404', detail: 'work item polyforge#41' }) };
      return { status: 200, body: JSON.stringify({ followup: item({ id: ids[b.title] }), created: b.title !== 'retry budget is not logged', linked: true }) };
    },
    'POST /aihub/api/v1/followups/fu_1/claim': (s: Seen) => {
      decisions.push('claim ' + s.body);
      return { status: 200, body: JSON.stringify(item({ state: 'claimed' })) };
    },
    'POST /aihub/api/v1/followups/fu_3/dismiss': (s: Seen) => {
      decisions.push('dismiss ' + s.body);
      return { status: 200, body: JSON.stringify(item({ id: 'fu_3', state: 'dismissed' })) };
    },
  });
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    const dry = await runPf(['file', 'followup', 'import-memories', '--project', 'polyforge', '--dry-run'], env);
    assert.deepEqual(dry, { code: 0, stdout: 'would import 2 ledger(s), 3 item(s): 0 new, 4 source(s) added, 0 claim(s), 0 dismissal(s)\n', stderr: '' });
    assert.deepEqual(posts, [], 'a dry run writes nothing');
    const r = await runPf(['file', 'followup', 'import-memories', '--project', 'polyforge'], env);
    assert.equal(r.code, 1);
    assert.equal(r.stdout, 'imported 2 ledger(s), 3 item(s): 2 new, 3 source(s) added, 1 claim(s), 1 dismissal(s)\n');
    assert.match(r.stderr, /^not imported: follow-up ledger: polyforge#41 \(mem_new41\) row broken-row: CORE-404/m);
    assert.match(r.stderr, /1 row\(s\) not imported/);
    assert.deepEqual(posts, [
      { work_item: 'polyforge#41', title: 'F1 retry budget is not logged', severity: 'non-blocking' },
      { work_item: 'polyforge#41', title: 'F3 flaky e2e', severity: 'blocking' },
      { work_item: 'polyforge#41', title: 'broken row', severity: 'unrated' },
      { work_item: 'polyforge#42', title: 'retry budget is not logged', severity: 'unrated', recurs: 'fu_1' },
    ]);
    assert.deepEqual(decisions, ['claim {"work_item":"polyforge#43"}', 'dismiss {"reason":"slow hosts only"}']);
    assert.equal(st.seen.filter((s) => s.path.includes('mem_old41')).length, 0, 'an older record of a title is never read');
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
