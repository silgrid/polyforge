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
  return { writes, seen: st.seen, pf: (...argv: string[]) => runPf(argv, { ...sc.env, PF_DAEMON_SOCKET: st.socket, ...inSession }) };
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
  const adopt = { lane: 'develop', head: 'abcdef012345', source_work_item: 'old#1', current_step: 'build', workflow_status: 'running', steps_done: [], task_refs: [], wip_refs: [] };
  const f = await fixture(t, ticket('draft', { bundle_name: null, content: '' }), { 'POST /jobs/pf-42/adopt': { status: 200, body: JSON.stringify(adopt) } });
  const r = await f.pf('submit', 'pf-42', '--adopt-capsule', 'chain.bundle');
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(f.writes().slice(1), [['PATCH /aihub/api/v1/work-items/pf-42', { bundle_name: 'develop' }], readied('draft'), claimed]);
});
