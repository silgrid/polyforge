// prep.test.ts — the person's side of the preparation: `pf file analysis confirm` (ready, not submitted), the approval
// an AI-started ticket needs, and what a create or an edit that binds a lane leaves to the review.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runPf, scratch, startStation, writeDevelopLane, type Seen } from './helpers.ts';

const T = { timeout: 20_000 };
const noIndex = { status: 200, body: '{"profiles":[],"index":[]}' };
const depsRoute = 'GET /aihub/api/v1/work-items/wi_abc/dependencies';
const dependencies = (...edges: object[]) => ({ status: 200, body: JSON.stringify({ blocking: [], blocked_by: edges }) });

const analysis = '## 分析\n\n### 1. 改动范围\n\n组件：1 个（core）\n';

function ticket(status: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ id: 'wi_abc', slug: 'pf-42', project: 'polyforge', status, content: '## 背景\n\nx\n\n## 验收\n\n- AC1 x\n\n' + analysis, updated_at: 't1', ...extra });
}

const patchOf = (seen: Seen[]): Record<string, any> => JSON.parse(seen.find((s) => s.method === 'PATCH')!.body);

test('confirm moves a waiting ticket to ready in one PATCH, its body untouched, and submits nothing', T, async () => {
  const sc = await scratch();
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/work-items/pf-42': { status: 200, body: ticket('needs_owner') },
    [depsRoute]: dependencies(),
    'PATCH /aihub/api/v1/work-items/wi_abc': { status: 200, body: ticket('ready') },
  });
  try {
    const r = await runPf(['--user', 'usr_o', 'file', 'analysis', 'confirm', 'pf-42'], { ...sc.env, PF_DAEMON_SOCKET: st.socket });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, '已确认，转为就绪，没有提交：pf-42\n');
    assert.deepEqual(patchOf(st.seen), { expected_updated_at: 't1', transition: { from: 'needs_owner', to: 'ready' } });
    assert.deepEqual(st.seen.filter((s) => s.method !== 'GET').map((s) => s.method), ['PATCH']);
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('confirm on an AI-started ticket: refused without --approve (nothing written); with it the transition carries approve', T, async () => {
  const sc = await scratch();
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/work-items/pf-42': { status: 200, body: ticket('needs_owner', { source: 'ai' }) },
    [depsRoute]: dependencies(),
    'PATCH /aihub/api/v1/work-items/wi_abc': { status: 200, body: ticket('ready', { source: 'ai' }) },
  });
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    const no = await runPf(['file', 'analysis', 'confirm', 'pf-42'], env);
    assert.equal(no.code, 1);
    assert.ok(no.stderr.includes('started by an AI (source ai)') && no.stderr.includes('--approve'), no.stderr);
    assert.equal(st.seen.filter((s) => s.method === 'PATCH').length, 0);
    const yes = await runPf(['file', 'analysis', 'confirm', 'pf-42', '--approve'], env);
    assert.equal(yes.code, 0, yes.stderr);
    assert.deepEqual(patchOf(st.seen).transition, { from: 'needs_owner', to: 'ready', approve: true });
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test("confirm on the butler's ticket: refused without --approve, save its fix of what a step found", T, async () => {
  for (const [attrs, refused] of [[{}, true], [{ claim_for: { user: 'usr_1', reason: 'fixes:pf-3' } }, false]] as const) {
    const sc = await scratch();
    const st = await startStation(sc.dir, {
      'GET /profiles': noIndex,
      'GET /aihub/api/v1/work-items/pf-42': { status: 200, body: ticket('needs_owner', { source: 'butler', attrs }) },
      [depsRoute]: dependencies(),
    'PATCH /aihub/api/v1/work-items/wi_abc': { status: 200, body: ticket('ready', { source: 'butler', attrs }) },
    });
    try {
      const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
      const r = await runPf(['file', 'analysis', 'confirm', 'pf-42'], env);
      if (refused) {
        assert.equal(r.code, 1);
        assert.ok(r.stderr.includes('started by an AI (source butler)') && r.stderr.includes('--approve'), r.stderr);
        assert.equal(st.seen.filter((s) => s.method === 'PATCH').length, 0);
      } else {
        assert.equal(r.code, 0, r.stderr);
        assert.deepEqual(patchOf(st.seen).transition, { from: 'needs_owner', to: 'ready' });
      }
    } finally {
      await st.close();
      sc.cleanup();
    }
  }
});

test('pf resume is gone: a parked work item continues with pf answer, nothing reaches the hub', T, async () => {
  const sc = await scratch();
  const st = await startStation(sc.dir, { 'GET /profiles': noIndex });
  try {
    for (const args of [['resume', 'pf-42'], ['resume', 'pf-42', '--replan']]) {
      const r = await runPf(args, { ...sc.env, PF_DAEMON_SOCKET: st.socket });
      assert.notEqual(r.code, 0, args.join(' '));
    }
    assert.equal(st.seen.filter((s) => s.path.startsWith('/aihub/')).length, 0);
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('file edit of a running work item\'s acceptance says it goes back to draft at its next step boundary', T, async () => {
  const sc = await scratch();
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'PATCH /aihub/api/v1/work-items/pf-42': { status: 200, body: ticket('running') },
  });
  try {
    const r = await runPf(['file', 'edit', 'pf-42', '--content', '## 验收\n\n- AC1 y\n'], { ...sc.env, PF_DAEMON_SOCKET: st.socket });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stderr.includes('sends it back to draft at its next step boundary'), r.stderr);
    const quiet = await runPf(['file', 'edit', 'pf-42', '--priority', 'high'], { ...sc.env, PF_DAEMON_SOCKET: st.socket });
    assert.equal(quiet.stderr, '', 'a priority edit takes effect at once, nothing to say');
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('file create and edit --bundle ask the host for nothing but its lanes: the draft waits for its review', T, async () => {
  const sc = await scratch();
  const draft = JSON.stringify({ id: 'wi_abc', slug: 'pf-42', project: 'polyforge', status: 'draft', bundle_name: 'develop', goal: 'g', updated_at: 't1' });
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'GET /status': { status: 200, body: JSON.stringify({ machine_id: 'm1', workflows_dir: writeDevelopLane(sc.dir + '/lanes'), custom_workflows_dir: sc.dir + '/custom-workflows', jobs: [], queue: {} }) },
    'POST /aihub/api/v1/work-items': { status: 200, body: draft },
    'PATCH /aihub/api/v1/work-items/pf-42': { status: 200, body: draft },
  });
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    for (const args of [['create', '--project', 'polyforge', '--goal', 'g', '--bundle', 'develop'], ['edit', 'pf-42', '--bundle', 'develop']]) {
      const r = await runPf(['file', ...args], env);
      assert.equal(r.code, 0, r.stderr);
    }
    assert.deepEqual(st.seen.filter((s) => s.method !== 'GET').map((s) => `${s.method} ${s.path}`),
      ['POST /aihub/api/v1/work-items', 'PATCH /aihub/api/v1/work-items/pf-42']);
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('a decision the AIHub refuses says why: not the reporter, a maintainer or an admin (AUTH-403); moved on meanwhile (STATUS_CHANGED, CONTENT_STALE)', T, async () => {
  const sc = await scratch();
  const refusals = [
    [{ code: 'AUTH-403', detail: 'only the reporter, a maintainer or an admin may move it on' }, 403, /only its reporter, a project maintainer or an admin may decide/],
    [{ code: 'CORE-409', detail: 'work item wi_abc is ready, not needs_owner', extra: { reason: 'STATUS_CHANGED' } }, 409, /changed meanwhile — it was not moved/],
    [{ code: 'CORE-409', detail: 'changed since it was read', extra: { reason: 'CONTENT_STALE' } }, 409, /changed meanwhile — it was not moved/],
  ] as const;
  for (const [envelope, status, want] of refusals) {
    const st = await startStation(sc.dir, {
      'GET /profiles': noIndex,
      'GET /aihub/api/v1/work-items/pf-42': { status: 200, body: ticket('needs_owner') },
      [depsRoute]: dependencies(),
    'PATCH /aihub/api/v1/work-items/wi_abc': { status, body: JSON.stringify(envelope) },
    });
    try {
      const r = await runPf(['file', 'analysis', 'confirm', 'pf-42'], { ...sc.env, PF_DAEMON_SOCKET: st.socket });
      assert.notEqual(r.code, 0);
      assert.match(r.stderr, want);
    } finally {
      await st.close();
    }
  }
  sc.cleanup();
});

test('confirm on a ticket whose predecessor was canceled is refused and says how to go on; the ticket is not moved', T, async () => {
  const sc = await scratch();
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/work-items/pf-42': { status: 200, body: ticket('needs_owner') },
    [depsRoute]: dependencies({ wi_id: 'wi_7', slug: 'pf-7', status: 'canceled', kind: 'blocks' }),
    'PATCH /aihub/api/v1/work-items/wi_abc': { status: 200, body: ticket('needs_owner') },
  });
  try {
    const r = await runPf(['file', 'analysis', 'confirm', 'pf-42'], { ...sc.env, PF_DAEMON_SOCKET: st.socket });
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.stderr, /CORE-409: pf-42 waits on pf-7 \(canceled\).*pf file dep rm pf-7 pf-42/);
    assert.ok(!st.seen.some((s) => s.method === 'PATCH'), 'nothing written');
  } finally {
    await st.close();
  }
  sc.cleanup();
});

test('confirm on a draft (not reviewed yet) is refused before anything is written', T, async () => {
  const sc = await scratch();
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/work-items/pf-42': { status: 200, body: ticket('draft') },
  });
  try {
    const r = await runPf(['file', 'analysis', 'confirm', 'pf-42'], { ...sc.env, PF_DAEMON_SOCKET: st.socket });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /the ticket is draft, not waiting on a person.*pf file review pf-42/);
    assert.ok(!st.seen.some((s) => s.method === 'PATCH'), 'nothing written');
  } finally {
    await st.close();
  }
  sc.cleanup();
});

test('confirm writes the blocks edges item 4\'s 依赖 line names before the ready move; a refused edge stops the confirm', T, async () => {
  const withDeps = (status: string) => JSON.stringify({ id: 'wi_abc', slug: 'polyforge#42', project: 'polyforge', status, updated_at: 't1',
    content: '## 背景\n\nx\n\n## 验收\n\n- AC1 x\n\n' + analysis + '\n### 4. 与其他未完成票的依赖或冲突\n\n依赖：after #7, after #8\n' });
  const sc = await scratch();
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/work-items/pf-42': { status: 200, body: withDeps('needs_owner') },
    'POST /aihub/api/v1/work-items/wi_abc/dependencies': { status: 200, body: '{}' },
    [depsRoute]: dependencies(),
    'PATCH /aihub/api/v1/work-items/wi_abc': { status: 200, body: withDeps('ready') },
  });
  try {
    const r = await runPf(['file', 'analysis', 'confirm', 'pf-42'], { ...sc.env, PF_DAEMON_SOCKET: st.socket });
    assert.equal(r.code, 0, r.stderr);
    const writes = st.seen.filter((s) => s.method !== 'GET').map((s) => `${s.method} ${s.path} ${s.method === 'POST' ? s.body : ''}`.trim());
    assert.deepEqual(writes, [
      'POST /aihub/api/v1/work-items/wi_abc/dependencies {"blocking_wi_id":"polyforge#7","kind":"blocks"}',
      'POST /aihub/api/v1/work-items/wi_abc/dependencies {"blocking_wi_id":"polyforge#8","kind":"blocks"}',
      'PATCH /aihub/api/v1/work-items/wi_abc',
    ]);
  } finally {
    await st.close();
    sc.cleanup();
  }
  const sc2 = await scratch();
  const st2 = await startStation(sc2.dir, {
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/work-items/pf-42': { status: 200, body: withDeps('needs_owner') },
    'POST /aihub/api/v1/work-items/wi_abc/dependencies': { status: 404, body: '{"code":"CORE-404","detail":"work item polyforge#7"}' },
  });
  try {
    const r = await runPf(['file', 'analysis', 'confirm', 'pf-42'], { ...sc2.env, PF_DAEMON_SOCKET: st2.socket });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /依赖 line names polyforge#7.*was not confirmed/);
    assert.equal(st2.seen.filter((s) => s.method === 'PATCH').length, 0);
  } finally {
    await st2.close();
    sc2.cleanup();
  }
});
