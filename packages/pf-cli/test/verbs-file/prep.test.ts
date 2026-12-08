// prep.test.ts — the person's side of the preparation: `pf file analysis confirm` (accept every recommendation),
// `pf file analysis answer` (answers into `## 已定`, back to draft, an update round) and the approval an AI-started
// ticket needs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runPf, scratch, startStation, type Seen } from './helpers.ts';

const T = { timeout: 20_000 };
const noIndex = { status: 200, body: '{"profiles":[],"index":[]}' };

const analysis = [
  '## 分析', '', '<!-- pf:auto-analysis task_0123456789abcdef unconfirmed -->', '',
  '### 1. 改动范围', '', '估算：app 新增 1 个文件、修改 1 个文件、单元 1 个', '组件：1 个（core）', '',
  '### 2. 验收', '', '- AC1 x (proof: `t`, run in app; expect: ok)', '', '### 7. 已定（原型验证）', '', '无', '',
  '### 8. 问人清单', '', '- [改变产品行为] 默认开还是关？选项：A 开／B 关；推荐：B', '',
].join('\n');

function ticket(status: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ id: 'wi_abc', slug: 'pf-42', project: 'polyforge', status, content: '## 背景\n\nx\n\n## 验收\n\n- AC1 x\n\n' + analysis, updated_at: 't1', ...extra });
}

const patchOf = (seen: Seen[]): Record<string, any> => JSON.parse(seen.find((s) => s.method === 'PATCH')!.body);

test('confirm on a ticket waiting on answers: the marker goes, the recommendations go into 已定, needs_owner → ready in one PATCH', T, async () => {
  const sc = scratch();
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/work-items/pf-42': { status: 200, body: ticket('needs_owner') },
    'PATCH /aihub/api/v1/work-items/wi_abc': { status: 200, body: ticket('ready') },
  });
  try {
    const r = await runPf(['--user', 'usr_o', 'file', 'analysis', 'confirm', 'pf-42'], { ...sc.env, PF_DAEMON_SOCKET: st.socket });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stdout.includes('已确认分析（按建议放行'), r.stdout);
    const p = patchOf(st.seen);
    assert.deepEqual(p.transition, { from: 'needs_owner', to: 'ready' });
    assert.equal(p.expected_updated_at, 't1');
    assert.ok(!p.content.includes('pf:auto-analysis'));
    assert.match(p.content, /## 已定\n\n- 按建议（\d{4}-\d{2}-\d{2}，usr_o）：默认开还是关？选项：A 开／B 关；推荐：B\n\n## 分析/);
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('confirm on an AI-started ticket: refused without --approve (nothing written); with it the transition carries approve', T, async () => {
  const sc = scratch();
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/work-items/pf-42': { status: 200, body: ticket('needs_owner', { source: 'ai' }) },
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
    const sc = scratch();
    const st = await startStation(sc.dir, {
      'GET /profiles': noIndex,
      'GET /aihub/api/v1/work-items/pf-42': { status: 200, body: ticket('needs_owner', { source: 'butler', attrs }) },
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

test('answer: the answers into 已定 (dated, named), needs_owner → draft, then the update round at the station', T, async () => {
  const sc = scratch();
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/work-items/pf-42': { status: 200, body: ticket('needs_owner') },
    'PATCH /aihub/api/v1/work-items/wi_abc': { status: 200, body: ticket('draft') },
    'POST /analysis/redo': { status: 200, body: '{"state":"scheduled","task_id":"task_9","request_id":"ana_1"}' },
  });
  try {
    const r = await runPf(['--user', 'usr_o', 'file', 'analysis', 'answer', 'pf-42', '--content', '选 A\n- 另外不要动 B'], { ...sc.env, PF_DAEMON_SOCKET: st.socket });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, '已记下回答，票回到草稿；更新分析已安排：task_9\n');
    const p = patchOf(st.seen);
    assert.deepEqual(p.transition, { from: 'needs_owner', to: 'draft' });
    assert.match(p.content, /## 已定\n\n- 回答（\d{4}-\d{2}-\d{2}，usr_o）：选 A\n- 另外不要动 B\n\n## 分析/);
    assert.ok(p.content.includes('pf:auto-analysis'), 'the marker stays for the update round');
    const redo = st.seen.find((s) => s.path === '/analysis/redo')!;
    assert.deepEqual(JSON.parse(redo.body), { work_item_id: 'wi_abc', project: 'polyforge', mode: 'update' });
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('answer: a ticket not waiting on answers, or no --content, is refused before anything is written', T, async () => {
  const sc = scratch();
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/work-items/pf-42': { status: 200, body: ticket('ready') },
  });
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    const r = await runPf(['file', 'analysis', 'answer', 'pf-42', '--content', 'x'], env);
    assert.equal(r.code, 1);
    assert.ok(r.stderr.includes('not waiting on answers (needs_owner)'), r.stderr);
    const n = await runPf(['file', 'analysis', 'answer', 'pf-42'], env);
    assert.equal(n.code, 1);
    assert.ok(n.stderr.includes('--content is required'), n.stderr);
    assert.equal(st.seen.filter((s) => s.method === 'PATCH').length, 0);
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('confirm on a waiting ticket whose analysis carries no marker (a session report, a waiver, the cascade) still moves it to ready', T, async () => {
  const sc = scratch();
  const plain = JSON.stringify({ id: 'wi_abc', slug: 'pf-42', project: 'polyforge', status: 'needs_owner', content: '## 验收\n\n- AC1 x\n\n## 分析\n\n免分析（2026-12-07，owner）\n', updated_at: 't1' });
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/work-items/pf-42': { status: 200, body: plain },
    'PATCH /aihub/api/v1/work-items/wi_abc': { status: 200, body: ticket('ready') },
  });
  try {
    const r = await runPf(['file', 'analysis', 'confirm', 'pf-42'], { ...sc.env, PF_DAEMON_SOCKET: st.socket });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(patchOf(st.seen).transition, { from: 'needs_owner', to: 'ready' });
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('pf resume --replan: back to draft at the hub, then this machine\'s station replans its analysis (warn only)', T, async () => {
  const sc = scratch();
  const parked = JSON.stringify({ id: 'wi_abc', slug: 'pf-42', project: 'polyforge', status: 'parked', updated_at: 't1' });
  for (const station of [{ status: 200, body: '{"state":"scheduled","task_id":"task_1","request_id":"redo_1"}' }, { status: 409, body: '{"code":"DAEMON-409","detail":"analysis redo: no lane"}' }]) {
    const st = await startStation(sc.dir, {
      'GET /profiles': noIndex,
      'GET /aihub/api/v1/work-items/pf-42': { status: 200, body: parked },
      'POST /aihub/api/v1/work-items/pf-42/resume-parked': { status: 200, body: ticket('draft') },
      'POST /analysis/redo': station,
    });
    try {
      const r = await runPf(['resume', 'pf-42', '--replan'], { ...sc.env, PF_DAEMON_SOCKET: st.socket });
      assert.equal(r.code, 0, r.stderr);
      assert.ok(r.stdout.includes('back to draft'), r.stdout);
      const redo = st.seen.find((s) => s.path === '/analysis/redo')!;
      assert.deepEqual(JSON.parse(redo.body), { work_item_id: 'wi_abc', project: 'polyforge', mode: 'replan' });
      if (station.status !== 200) assert.ok(r.stderr.includes('its new analysis was not scheduled'), r.stderr);
      else assert.equal(r.stderr, '');
    } finally {
      await st.close();
    }
  }
  sc.cleanup();
});

test('file edit of a running work item\'s acceptance says it goes back to draft at its next step boundary', T, async () => {
  const sc = scratch();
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

test('file create --suggest-lane: no lane, the attrs say the analysis suggests one, the station is asked; not with --bundle', T, async () => {
  const sc = scratch();
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'POST /aihub/api/v1/work-items': { status: 200, body: JSON.stringify({ id: 'wi_abc', slug: 'pf-42', project: 'polyforge', status: 'draft', goal: 'g', updated_at: 't1' }) },
    'POST /analysis/enqueue': { status: 200, body: '{"state":"scheduled","task_id":"task_5"}' },
  });
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    const r = await runPf(['file', 'create', '--project', 'polyforge', '--goal', 'g', '--suggest-lane'], env);
    assert.equal(r.code, 0, r.stderr);
    const create = st.seen.find((s) => s.method === 'POST' && s.path === '/aihub/api/v1/work-items')!;
    const body = JSON.parse(create.body);
    assert.equal(body.bundle_name, undefined);
    assert.deepEqual(body.attrs, { prep_lane: 'suggest' });
    assert.ok(st.seen.some((s) => s.path === '/analysis/enqueue'), 'the analysis is asked for');
    assert.ok(r.stderr.includes('分析已安排：task_5'), r.stderr);
    const both = await runPf(['file', 'create', '--project', 'polyforge', '--goal', 'g', '--suggest-lane', '--bundle', 'develop'], env);
    assert.equal(both.code, 1);
    assert.ok(both.stderr.includes('does not go with --bundle'), both.stderr);
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('confirm on a ticket filed without a lane binds the suggested lane in the same write; --bundle names another', T, async () => {
  const sc = scratch();
  const suggested = JSON.stringify({ id: 'wi_abc', slug: 'pf-42', project: 'polyforge', status: 'needs_owner', bundle_name: null, attrs: { prep_lane: 'suggest' }, updated_at: 't1',
    content: '## 验收\n\n- AC1 x\n\n' + analysis + '\n### 9. 建议车道\n\n建议车道：develop\n\n改代码\n' });
  for (const [args, want] of [[[], 'develop'], [['--bundle', 'micro'], 'micro']] as const) {
    const st = await startStation(sc.dir, {
      'GET /profiles': noIndex,
      'GET /aihub/api/v1/work-items/pf-42': { status: 200, body: suggested },
      'PATCH /aihub/api/v1/work-items/wi_abc': { status: 200, body: ticket('ready') },
    });
    try {
      const r = await runPf(['file', 'analysis', 'confirm', 'pf-42', ...args], { ...sc.env, PF_DAEMON_SOCKET: st.socket });
      assert.equal(r.code, 0, r.stderr);
      const p = patchOf(st.seen);
      assert.equal(p.bundle_name, want);
      assert.deepEqual(p.transition, { from: 'needs_owner', to: 'ready' });
    } finally {
      await st.close();
    }
  }
  sc.cleanup();
});

test('a decision the AIHub refuses says why: not the reporter, a maintainer or an admin (CORE-403); moved on meanwhile (STATUS_CHANGED)', T, async () => {
  const sc = scratch();
  const refusals = [
    [{ code: 'CORE-403', detail: 'only the reporter, a maintainer or an admin may move it on' }, 403, /only its reporter, a project maintainer or an admin may decide/],
    [{ code: 'CORE-409', detail: 'work item wi_abc is ready, not needs_owner', extra: { reason: 'STATUS_CHANGED' } }, 409, /moved on meanwhile — nothing was written/],
  ] as const;
  for (const [envelope, status, want] of refusals) {
    for (const args of [['confirm', 'pf-42'], ['answer', 'pf-42', '--content', 'B']]) {
      const st = await startStation(sc.dir, {
        'GET /profiles': noIndex,
        'GET /aihub/api/v1/work-items/pf-42': { status: 200, body: ticket('needs_owner') },
        'PATCH /aihub/api/v1/work-items/wi_abc': { status, body: JSON.stringify(envelope) },
      });
      try {
        const r = await runPf(['file', 'analysis', ...args], { ...sc.env, PF_DAEMON_SOCKET: st.socket });
        assert.notEqual(r.code, 0);
        assert.match(r.stderr, want);
        assert.ok(!st.seen.some((s) => s.method === 'POST'), 'no update round after a refused answer');
      } finally {
        await st.close();
      }
    }
  }
  sc.cleanup();
});

test('confirm on a draft (its analysis still running, or not decided yet) is refused before anything is written', T, async () => {
  const sc = scratch();
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/work-items/pf-42': { status: 200, body: ticket('draft') },
  });
  try {
    const r = await runPf(['file', 'analysis', 'confirm', 'pf-42'], { ...sc.env, PF_DAEMON_SOCKET: st.socket });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /the ticket is draft — its analysis is still running or not decided yet/);
    assert.match(r.stderr, /pf file analysis redo pf-42/);
    assert.ok(!st.seen.some((s) => s.method === 'PATCH'), 'nothing written');
  } finally {
    await st.close();
  }
  sc.cleanup();
});

test('confirm writes the blocks edges item 4\'s 依赖 line names before the ready move; a refused edge stops the confirm', T, async () => {
  const withDeps = (status: string) => JSON.stringify({ id: 'wi_abc', slug: 'polyforge#42', project: 'polyforge', status, updated_at: 't1',
    content: '## 背景\n\nx\n\n## 验收\n\n- AC1 x\n\n' + analysis + '\n### 4. 与其他未完成票的依赖或冲突\n\n依赖：after #7, after #8\n' });
  const sc = scratch();
  const st = await startStation(sc.dir, {
    'GET /profiles': noIndex,
    'GET /aihub/api/v1/work-items/pf-42': { status: 200, body: withDeps('needs_owner') },
    'POST /aihub/api/v1/work-items/wi_abc/dependencies': { status: 200, body: '{}' },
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
  const sc2 = scratch();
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
