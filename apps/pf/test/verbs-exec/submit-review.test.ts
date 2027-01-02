import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { noIndex, inSession, runPf, scratch, fakeStation, type Answer, type Seen } from '../helpers.ts';
const T = { timeout: 20_000 };
const reviewed = '## Acceptance\n\n- AC1 it works\n\n## 分析\n\n- fixture\n';

function ticket(status: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: 'wi_abc', slug: 'pf-42', seq: 42, project: 'polyforge', goal: 'the goal', status, priority: 'normal', content: reviewed,
    source: 'human', bundle_name: 'develop', updated_at: 't1', ...extra };
}
function writeLane(root: string, name: string, acceptance: string) {
  const dir = join(root, name);
  mkdirSync(join(dir, 'steps'), { recursive: true });
  writeFileSync(join(dir, 'LANE.md'), `---\nformat: 1\nlane: ${name}\nsummary: test lane\nacceptance: ${acceptance}\nsteps:\n  - { id: build, run: session, brief: steps/build.md }\n---\n`);
  writeFileSync(join(dir, 'steps', 'build.md'), `---\nname: build\ndescription: test\n---\n\nRun build.\n`);
}

async function fixture(t: { after(fn: () => Promise<void>): void }, wi: Record<string, unknown>, extra: Record<string, Answer | ((s: Seen) => Answer)> = {}) {
  const sc = await scratch();
  const lanes = join(sc.dir, 'lanes');
  writeLane(lanes, 'develop', 'required');
  writeLane(lanes, 'integrate', 'none');
  const now = { ...wi };
  const patch = (s: Seen): Answer => {
    const { transition, ...fields } = JSON.parse(s.body);
    Object.assign(now, fields, transition ? { status: transition.to } : {});
    return { status: 200, body: JSON.stringify(now) };
  };
  const st = await fakeStation({
    'GET /profiles': noIndex,
    'GET /workflow/status': { body: '{"runs":[]}' },
    'GET /status': { status: 200, body: JSON.stringify({ machine_id: 'm1', workflows_dir: lanes, custom_workflows_dir: join(sc.dir, 'custom-workflows'), jobs: [], queue: {} }) },
    'GET /aihub/api/v1/work-items/pf-42': () => ({ status: 200, body: JSON.stringify(now) }),
    'GET /aihub/api/v1/work-items/wi_abc/dependencies': { status: 200, body: '{"blocking":[],"blocked_by":[]}' },
    'PATCH /aihub/api/v1/work-items/wi_abc': patch,
    'PATCH /aihub/api/v1/work-items/pf-42': patch,
    'POST /jobs/pf-42/claim': { status: 200, body: JSON.stringify({ accepted: true, work_item_id: 'wi_abc', state: 'claimed', machine_id: 'm1', capsule_path: '/capsules/wi_abc' }) },
    ...extra,
  });
  t.after(async () => { await st.close(); sc.cleanup(); });
  const writes = () => st.seen.filter((s) => s.method !== 'GET').map((s) => [`${s.method} ${s.path}`, JSON.parse(s.body)]);
  return { dir: sc.dir, writes, seen: st.seen, pf: (...argv: string[]) => runPf(argv, { ...sc.env, PF_DAEMON_SOCKET: st.socket, ...inSession }, { cwd: sc.dir }) };
}
const claimed = ['POST /jobs/pf-42/claim', { priority: 'normal' }];
const readied = (from: string, extra = {}) => ['PATCH /aihub/api/v1/work-items/wi_abc', { expected_updated_at: 't1', transition: { from, to: 'ready', note: 'pf submit', ...extra } }];

for (const [name, wi, want] of [
  ['a draft on a lane that requires acceptance', ticket('draft'), /^pf: submit: pf-42 is a draft whose plan is not reviewed yet[^]*pf file review pf-42 --content @<conclusion>[^]*--skip/],
  ['a draft with no workflow', ticket('draft', { bundle_name: null }), /^pf: submit: pf-42 names no workflow[^]*pf file review pf-42 --content/],
  ['a waiting ticket with no workflow', ticket('needs_owner', { bundle_name: null }), /^pf: submit: pf-42 names no workflow/],
  ['an AI-started ticket without --approve', ticket('needs_owner', { source: 'ai' }), /^pf: submit: pf-42: this ticket was started by an AI \(source ai\).*--approve/],
] as const) {
  test(`submit refuses ${name}; the ticket is unchanged and the project settings are not read`, T, async (t) => {
    const f = await fixture(t, wi);
    const r = await f.pf('submit', 'pf-42', '--allow-no-acceptance');
    assert.equal(r.code, 1);
    assert.match(r.stderr, want);
    assert.deepEqual(f.writes(), []);
    assert.ok(!f.seen.some((s) => s.path.includes('/projects/')));
  });
}

test('submit takes a ticket waiting on its owner, an AI-started one with --approve, and a draft on a lane that requires no acceptance', T, async (t) => {
  for (const [wi, argv, move] of [
    [ticket('needs_owner'), [], readied('needs_owner')],
    [ticket('needs_owner', { source: 'ai' }), ['--approve'], readied('needs_owner', { approve: true })],
    [ticket('draft', { bundle_name: 'integrate', content: '' }), [], readied('draft')],
  ] as const) {
    const f = await fixture(t, wi);
    const r = await f.pf('submit', 'pf-42', ...argv);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stdout.startsWith('submitted pf-42 (accepted by the local daemon)\n'), r.stdout);
    assert.deepEqual(f.writes(), [move, claimed]);
  }
});

test('--session takes a draft without a review or an analysis; its acceptance is still checked', T, async (t) => {
  const claim = { 'POST /jobs/pf-42/session-claim': { status: 200, body: JSON.stringify({ slug: 'pf-42', machine_id: 'm1', work_item_id: 'wi_abc', state: 'held' }) } };
  const f = await fixture(t, ticket('draft', { content: '## Acceptance\n\n- AC1 it works\n' }), claim);
  const r = await f.pf('submit', 'pf-42', '--session');
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(f.writes(), [['POST /jobs/pf-42/session-claim', {}]]);
  const none = await fixture(t, ticket('draft', { content: '' }), claim);
  const refused = await none.pf('submit', 'pf-42', '--session');
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /has no acceptance section/);
  assert.deepEqual(none.writes(), []);
  const plain = await fixture(t, ticket('draft', { bundle_name: null, content: '' }), claim);
  assert.match((await plain.pf('submit', 'pf-42', '--session')).stderr, /has no acceptance section/);
  assert.deepEqual(plain.writes(), []);
});

test('session claim refuses --priority', T, async (t) => {
  const claim = { 'POST /jobs/pf-42/session-claim': { status: 200, body: JSON.stringify({ slug: 'pf-42', machine_id: 'm1', work_item_id: 'wi_abc', state: 'held' }) } };
  for (const priority of ['high', 'normal']) {
    const f = await fixture(t, ticket('ready'), claim);
    const r = await f.pf('submit', 'pf-42', '--session', '--priority', priority);
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.stderr, /--session takes no --adopt-capsule, --models or --priority/);
    assert.deepEqual(f.writes(), []);
  }
  const f = await fixture(t, ticket('ready'), claim);
  const r = await f.pf('submit', 'pf-42', '--session');
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(f.writes(), [['POST /jobs/pf-42/session-claim', {}]]);
});

test("--adopt-capsule binds the chain's lane to a draft and claims it, no review asked", T, async (t) => {
  const adopt = { lane: 'develop', head: '0123456789abcdef0123456789abcdef01234567', source_work_item: 'old#1', current_step: 'review', workflow_status: 'running', steps_done: ['build'], task_refs: ['demo-src'], wip_refs: ['demo-src'] };
  const f = await fixture(t, ticket('draft', { bundle_name: null, content: '' }), { 'POST /jobs/pf-42/adopt': { status: 200, body: JSON.stringify(adopt) } });
  const r = await f.pf('submit', 'pf-42', '--adopt-capsule', 'v02-import/chain.bundle');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, 'adopted capsule 0123456789ab of old#1 into pf-42: lane develop, resumes at step review, done: build, task repos: demo-src, uncommitted work: demo-src\n' +
    'submitted pf-42 (accepted by the local daemon)\nplacement: claimed by machine m1, capsule /capsules/wi_abc\n');
  assert.deepEqual(f.writes(), [
    ['POST /jobs/pf-42/adopt', { bundle: join(f.dir, 'v02-import/chain.bundle') }],
    ['PATCH /aihub/api/v1/work-items/pf-42', { bundle_name: 'develop' }],
    readied('draft'),
    claimed,
  ]);

  const fresh = await fixture(t, ticket('ready', { bundle_name: null, content: '' }), {
    'POST /jobs/pf-42/adopt': { status: 200, body: JSON.stringify({ ...adopt, current_step: '', steps_done: [], task_refs: [], wip_refs: [] }) },
  });
  const firstStep = await fresh.pf('submit', 'pf-42', '--adopt-capsule', '/abs/chain.bundle');
  assert.equal(firstStep.code, 0, firstStep.stderr);
  assert.equal(firstStep.stdout, 'adopted capsule 0123456789ab of old#1 into pf-42: lane develop, resumes at the first step\n' +
    'submitted pf-42 (accepted by the local daemon)\nplacement: claimed by machine m1, capsule /capsules/wi_abc\n');
  assert.deepEqual(fresh.writes(), [
    ['POST /jobs/pf-42/adopt', { bundle: '/abs/chain.bundle' }],
    ['PATCH /aihub/api/v1/work-items/pf-42', { bundle_name: 'develop' }],
    claimed,
  ]);

  const bound = await fixture(t, ticket('ready', { bundle_name: 'develop', content: '' }), {
    'POST /jobs/pf-42/adopt': { status: 200, body: JSON.stringify({ ...adopt, work_item_id: 'wi_abc', bound_lane: 'develop' }) },
  });
  const asJson = await bound.pf('--json', 'submit', 'pf-42', '--adopt-capsule', '/abs/chain.bundle');
  assert.equal(asJson.code, 0, asJson.stderr);
  assert.deepEqual(JSON.parse(asJson.stdout), {
    accepted: true, work_item_id: 'wi_abc', state: 'claimed', machine_id: 'm1', capsule_path: '/capsules/wi_abc',
    adopt: { ...adopt, work_item_id: 'wi_abc', lane_bound: false },
  });
  assert.deepEqual(bound.writes(), [['POST /jobs/pf-42/adopt', { bundle: '/abs/chain.bundle' }], claimed]);

  const refusedBody = '{"code":"DAEMON-409","detail":"adopt refused","extra":{"reason":"ADOPT_LANE_UNFIT"}}';
  const refused = await fixture(t, ticket('ready', { bundle_name: null, content: '' }), { 'POST /jobs/pf-42/adopt': { status: 409, body: refusedBody } });
  const stop = await refused.pf('--json', 'submit', 'pf-42', '--adopt-capsule', '/abs/chain.bundle');
  assert.deepEqual(stop, { code: 1, stdout: '', stderr: refusedBody + '\n' });
  assert.deepEqual(refused.writes(), [['POST /jobs/pf-42/adopt', { bundle: '/abs/chain.bundle' }]]);
});

test('submit acceptance check enforces criteria with default required lanes, accepts Chinese heading, and exempts unbound queued tickets', T, async (t) => {
  const noDir = { 'GET /status': { status: 200, body: JSON.stringify({ machine_id: 'm1', jobs: [], queue: {} }) } };
  const expectedHint = 'pf: submit: pf-42 has no acceptance section (no criterion listed under `## Acceptance` or `## 验收`), ' +
    'and its lane requires one (LANE.md `acceptance`, default required), so it was not submitted.\n' +
    'This ticket needs interaction first: settle its acceptance in the session and write it into the ticket ' +
    '(pf file edit pf-42 --content @file), then submit.\n' +
    'To submit it without acceptance anyway: pf submit pf-42 --allow-no-acceptance\n';

  const f1 = await fixture(t, ticket('ready', { content: '## 分析\n\n- ok\n' }), noDir);
  assert.deepEqual(await f1.pf('submit', 'pf-42'), { code: 1, stdout: '', stderr: expectedHint });
  assert.deepEqual(f1.writes(), []);

  const f2 = await fixture(t, ticket('ready', { content: '## Acceptance\n\nNo list items here.\n\n## 分析\n\n- ok\n' }));
  assert.deepEqual(await f2.pf('submit', 'pf-42'), { code: 1, stdout: '', stderr: expectedHint });
  assert.deepEqual(f2.writes(), []);

  const f3 = await fixture(t, ticket('ready', { content: '## 验收\n\n- AC1 通过\n\n## 分析\n\n- ok\n' }));
  const zh = await f3.pf('submit', 'pf-42');
  assert.equal(zh.code, 0, zh.stderr);
  assert.deepEqual(f3.writes(), [claimed]);

  const f4 = await fixture(t, ticket('queued', { bundle_name: null, content: '' }));
  const unbound = await f4.pf('submit', 'pf-42');
  assert.equal(unbound.code, 0, unbound.stderr);
  assert.deepEqual(f4.writes(), [claimed]);
});

test('submit refuses missing analysis even with --allow-no-acceptance, unless progress events exist or events fetch fails', T, async (t) => {
  const noAnalysis = ticket('ready', { content: '## Acceptance\n\n- AC1 ok\n' });
  const expectedErr = 'pf: submit: pf-42 has no analysis section (no content under `## 分析` or `## Analysis`), ' +
    'and its lane requires acceptance (LANE.md `acceptance`, default required), so it was not submitted.\n' +
    'Write the section, then review its plan: pf file review pf-42 --content @<conclusion>\n';

  for (const [label, wi, argv] of [
    ['missing both acceptance and analysis with --allow-no-acceptance', ticket('ready', { content: '## 背景\n\nan idea\n' }), ['submit', 'pf-42', '--allow-no-acceptance']],
    ['empty analysis heading only', ticket('ready', { content: '## Acceptance\n\n- AC1 ok\n\n## 分析\n' }), ['submit', 'pf-42']],
    ['ordinary filed and edited events only', noAnalysis, ['submit', 'pf-42']],
  ] as const) {
    const f = await fixture(t, wi, {
      'GET /aihub/api/v1/work-items/pf-42?include=events': {
        status: 200,
        body: JSON.stringify({ ...wi, attrs: { events: [{ type: 'work_item_filed' }, { type: 'wi_content_updated' }] } }),
      },
    });
    assert.deepEqual(await f.pf(...argv), { code: 1, stdout: '', stderr: expectedErr }, label);
    assert.deepEqual(f.writes(), [], label);
  }

  for (const [label, eventsAnswer] of [
    ['progress event', { status: 200, body: JSON.stringify({ ...noAnalysis, attrs: { events: [{ type: 'work_item_filed' }, { type: 'session_claimed' }] } }) }],
    ['resumed event', { status: 200, body: JSON.stringify({ ...noAnalysis, attrs: { events: [{ type: 'session_superseded' }, { type: 'wi_resumed' }] } }) }],
    ['events endpoint 500', { status: 500, body: '{"error":{"code":"CORE-500","detail":"db down"}}' }],
  ] as const) {
    const f = await fixture(t, noAnalysis, { 'GET /aihub/api/v1/work-items/pf-42?include=events': eventsAnswer });
    const r = await f.pf('submit', 'pf-42');
    assert.equal(r.code, 0, `${label}: ${r.stderr}`);
    assert.deepEqual(f.writes(), [claimed], label);
  }
});

test('submit validates --models locally before any request and sends normalized candidates', T, async (t) => {
  const bad: [string, string][] = [
    ['pi:a,,pi:b', 'models list has an empty candidate'],
    ['pi:a,pi:a', 'models list repeats "pi:a"'],
    [' ', 'models list has an empty candidate'],
    [',', 'models list has an empty candidate'],
    ['pi:a, pi:a', 'models list repeats "pi:a"'],
    ['p/a', '"p/a" needs a harness prefix (pi:… or claude:… or antigravity:… or codex:…)'],
    ['pi:a,p/b', '"p/b" needs a harness prefix (pi:… or claude:… or antigravity:… or codex:…)'],
    ['opencode:a', '"opencode:a" has an unknown harness prefix "opencode" (want pi:… or claude:… or antigravity:… or codex:…)'],
    ['claude:', '"claude:" names no model after the harness prefix (want pi:… or claude:… or antigravity:… or codex:…)'],
    ['pi:x/y,example-gateway/model-a', '"example-gateway/model-a" needs a harness prefix (pi:… or claude:… or antigravity:… or codex:…)'],
  ];
  const f = await fixture(t, ticket('ready'));
  for (const [value, err] of bad) {
    assert.deepEqual(await f.pf('submit', 'pf-42', '--models', value), { code: 1, stdout: '', stderr: `pf: submit: --models: ${err}\n` });
  }
  assert.deepEqual(f.seen, []);

  const ok = await f.pf('submit', 'pf-42', '--models', ' pi:p/a , claude:claude-opus-5-5');
  assert.equal(ok.code, 0, ok.stderr);
  assert.deepEqual(f.writes(), [['POST /jobs/pf-42/claim', { priority: 'normal', models: ['pi:p/a', 'claude:claude-opus-5-5'] }]]);

  const plain = await fixture(t, ticket('ready'));
  const okPlain = await plain.pf('submit', 'pf-42');
  assert.equal(okPlain.code, 0, okPlain.stderr);
  assert.deepEqual(plain.writes(), [claimed]);
});

test('submit refuses terminal tickets before posting a claim', T, async (t) => {
  for (const status of ['done', 'canceled', 'failed']) {
    const f = await fixture(t, ticket(status));
    assert.deepEqual(await f.pf('submit', 'pf-42'), {
      code: 1,
      stdout: '',
      stderr: `pf: submit: pf-42 is terminal (${status}); no claim or resume can start\n`,
    });
    assert.deepEqual(f.writes(), []);
  }
});
