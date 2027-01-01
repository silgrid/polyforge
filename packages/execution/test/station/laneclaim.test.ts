import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type LaneHeader, type LanePin } from '@polyforge/contract';
import { type api, hasAnalysis, hasAcceptance } from '@polyforge/contract/host';
import { laneClaims, type LaneClaimOptions } from '../../src/index.ts';
import { freezeSettings } from '@polyforge/workspace';
import { formatLane, workflow } from '@polyforge/workflow/host';

const pin: LanePin = { name: 'demo', source: 'workspace', version: 0, hash: 'sha256:' + 'c'.repeat(64) };
const header: LaneHeader = { lane: 'demo', format: 1, summary: 'test', steps: [{ id: 'sync', run: 'tool:sync' }] };
const content = '## Acceptance\n- a criterion\n## Analysis\nready';
const item = { id: 'wi_a', project: 'alpha', bundle_name: 'demo', status: 'ready', content, seq: 3 } as api.WorkItem;
const options = (root: string, hub: LaneClaimOptions['hub']): LaneClaimOptions => ({
  root, hub, machineID: 'here', workspace: () => join(root, 'ws'), settings: () => ({ models: ['pi:primary'] }),
  lanes: { read: async () => ({ header, pin }), snapshot: async () => ({ header, pin }), frozen: async () => ({ header, pin }) },
  contentFactsOf: text => ({ acceptance: hasAcceptance(text), analysis: hasAnalysis(text) }),
});

test('only an absent lane refuses submit and claim as missing, without taking the ticket', async t => {
  const root = await mkdtemp(join(tmpdir(), 'missing-lane-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const opts = options(root, {
    async getWorkItem() { return item; },
    async getWorkItemRaw() { return Buffer.from(JSON.stringify(item)); },
    async sessionClaim() { assert.fail('unavailable lane reached claim'); },
  });
  const dir = join(root, 'demo');
  const lanes: LaneClaimOptions['lanes'] = { ...opts.lanes, frozen: async () => { throw new Error('nothing frozen here'); } };
  lanes.read = async (name, bound) => {
    assert.equal(name, 'demo');
    if (bound) throw new Error('lane_pin hash mismatch');
    await readFile(join(dir, 'LANE.md'));
    await readFile(join(dir, 'brief.md'));
    return { header, pin };
  };
  const claims = laneClaims({ ...opts, lanes });
  const missing = { code: 'DAEMON-414', message: /WFC-123 the work item's lane demo is not in this daemon's lane set.*nothing is claimed/ };
  await assert.rejects(claims.submit(item.id), missing);
  await assert.rejects(claims.claim(item.id), missing);
  await assert.rejects(claims.prepare({ ...item, lane_pin: pin }), /lane_pin hash mismatch/);
  await mkdir(dir);
  await assert.rejects(claims.submit(item.id), { code: 'ENOENT', path: join(dir, 'LANE.md') });
  await writeFile(join(dir, 'LANE.md'), 'header');
  await assert.rejects(claims.submit(item.id), { code: 'ENOENT', path: join(dir, 'brief.md') });
  await mkdir(join(dir, 'brief.md'));
  await assert.rejects(claims.claim(item.id), { code: 'EISDIR' });
  assert.deepEqual(claims.pending(), []);
});

test('the session and settings survive losing a claim response and restarting before guard.open', async t => {
  const root = await mkdtemp(join(tmpdir(), 'claim-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let held = '';
  let lose = true;
  const opts = options(root, {
    async getWorkItemRaw() { return Buffer.from(JSON.stringify(item)); },
    async getWorkItem() { return held ? { ...item, status: 'running', lane_pin: { ...pin, version: undefined } } : item; },
    async sessionClaim(req) {
      assert.deepEqual(req.lane_pin, pin);
      if (!held) held = req.session_id;
      assert.ok(held === req.session_id);
      if (lose) { lose = false; throw new Error('connection lost'); }
      return {
        claim: { work_item_id: item.id, bundle_name: 'demo', repos: [{ name: 'src', url: '/src' }] } as api.SessionClaim,
        work_item: { ...item, status: 'running', lane_pin: { ...pin, version: undefined } },
      };
    },
  });
  const project = { memory_policy: { record: ['original'], skip: [] }, workflows: {
    demo: { step: {
      fix: { models: ['pi:yaml'], params: { mode: 'strict' } },
      review: { models: ['pi:other'], skip: true, by: 'human' as const },
    } },
  } };
  opts.settings = () => freezeSettings(project, 'demo', ['pi:default']);
  const first = laneClaims(opts);
  await first.submit(item.id, ['pi:explicit']);
  await assert.rejects(first.claim(item.id), /connection lost/);
  assert.ok(held === first.sessionID(item.id));
  assert.deepEqual(first.pending(), [item.id]);
  const retry = laneClaims({ ...opts, settings: () => freezeSettings({ memory_policy: { skip: ['new'] } }, 'demo', ['pi:changed']) });
  const claim = await retry.claim(item.id);
  assert.equal(claim.content, content);
  assert.deepEqual(claim.settings.models, ['pi:explicit']);
  assert.deepEqual(claim.settings.memory_policy, { record: ['original'], skip: [] });
  for (const id of ['fix', 'review', 'other']) {
    assert.deepEqual(claim.settings.step?.[id]?.models ?? claim.settings.models, ['pi:explicit']);
  }
  assert.deepEqual(claim.settings.step?.fix.params, { mode: 'strict' });
  assert.equal(claim.settings.step?.review.skip, true);
  assert.equal(claim.settings.step?.review.by, 'human');
  assert.deepEqual(project.workflows.demo.step.fix.models, ['pi:yaml']);
  assert.deepEqual(project.workflows.demo.step.review.models, ['pi:other']);
  assert.deepEqual(claim.repos, [{ name: 'src', source: '/src', target: 'main' }]);
  assert.deepEqual(claim.pin, pin);
  assert.ok(!JSON.stringify(claim).includes(held));
  const snapshot = await retry.snapshot(claim.lane, join(root, item.id, 'lane'), claim.pin);
  await retry.pin(item.id, snapshot.pin);
  await assert.rejects(retry.pin(item.id, { ...pin, hash: 'wrong' }), /lane_pin/);
  retry.forget(item.id);
  assert.equal(retry.sessionID(item.id), undefined);
  held = '';
  const fresh = await retry.claim(item.id);
  assert.deepEqual(fresh.settings.memory_policy, { skip: ['new'] });
  assert.deepEqual(fresh.settings.models, ['pi:explicit']);
  assert.deepEqual(claim.settings.memory_policy, { record: ['original'], skip: [] });
});

test('real acceptance and analysis are required before a claim unless the header opts out', async t => {
  const root = await mkdtemp(join(tmpdir(), 'submit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let text = '';
  const opts = options(root, {
    async getWorkItemRaw() { return Buffer.from(JSON.stringify(item)); },
    async getWorkItem() { return { ...item, content: text }; },
    async sessionClaim() { assert.fail('bad preparation reached claim'); },
  });
  const claims = laneClaims(opts);
  for (const [body, error] of [['## Analysis\nok', /acceptance/i], ['## 验收\n- 通过', /analysis/i]] as const) {
    text = body;
    await assert.rejects(claims.submit(item.id), error);
    await assert.rejects(claims.claim(item.id), error);
    assert.equal(claims.sessionID(item.id), undefined);
  }
  const automatic = laneClaims({ ...opts, lanes: { ...opts.lanes, read: async () => ({ header: { ...header, acceptance: 'none' }, pin }) } });
  text = '';
  assert.equal((await automatic.submit(item.id)).id, item.id);
});

async function realLane(root: string) {
  const roots = { factory: join(root, 'factory'), custom: join(root, 'custom-workflows') };
  await mkdir(join(roots.factory, 'demo'), { recursive: true });
  await writeFile(join(roots.factory, 'demo/LANE.md'), formatLane({ ...header, steps: [{ id: 'work', run: 'session', brief: 'work.md' }] }, 'body'));
  await writeFile(join(roots.factory, 'demo/work.md'), 'first');
  return roots;
}

test('a claim killed while freezing its lane leaves the ticket ready and without a pin; the next claim freezes it whole', async t => {
  const root = await mkdtemp(join(tmpdir(), 'freeze-kill-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const roots = await realLane(root), capsules = join(root, 'capsules');
  const code = `import { laneClaims } from '@polyforge/execution'; import { workflow } from '@polyforge/workflow/host';
    const { roots, root, item } = JSON.parse(process.argv[1]);
    await laneClaims({ root, machineID: 'here', workspace: () => root + '/ws', settings: () => ({}), contentFactsOf: () => ({ acceptance: true, analysis: true }), lanes: workflow(roots).lanes,
      hub: { getWorkItem: async () => item, sessionClaim: async () => { process.stdout.write('claimed'); throw new Error('unexpected'); } } }).claim(item.id);`;
  const killed = spawnSync(process.execPath, ['--conditions=source', '--input-type=module', '-e', code, JSON.stringify({ roots, root: capsules, item })],
    { cwd: join(import.meta.dirname, '../..'), encoding: 'utf8', env: { ...process.env, PF_CRASH_AT: 'lane.briefs-published' } });
  assert.deepEqual([killed.signal, killed.stdout], ['SIGKILL', ''], killed.stderr);
  const lane = join(capsules, item.id, 'lane');
  assert.deepEqual([existsSync(join(lane, 'work.md')), existsSync(join(lane, 'LANE.md'))], [true, false]);
  const { lanes } = workflow(roots);
  const claims = laneClaims({ ...options(capsules, {
    async getWorkItem() { return item; }, async getWorkItemRaw() { return null; },
    async sessionClaim(req) { return { claim: { repos: [] } as unknown as api.SessionClaim, work_item: { ...item, lane_pin: req.lane_pin } }; },
  }), lanes });
  assert.deepEqual([claims.pending(), claims.sessionID(item.id)], [[], undefined]);
  const claim = await claims.claim(item.id);
  assert.equal((await lanes.frozen(lane, claim.pin)).pin.hash, (await lanes.read('demo')).hash);
});

test('a returned ticket is claimed again on the lane frozen in its own directory, without the package or the content library', async t => {
  const root = await mkdtemp(join(tmpdir(), 'frozen-again-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const roots = await realLane(root), capsules = join(root, 'capsules'), lane = join(capsules, item.id, 'lane');
  const { lanes } = workflow(roots);
  const { pin: old } = await lanes.snapshot('demo', lane);
  await rm(roots.custom, { recursive: true });
  await writeFile(join(roots.factory, 'demo/work.md'), 'second');
  const claims = laneClaims({ ...options(capsules, {
    async getWorkItem() { return { ...item, lane_pin: old as api.LanePin }; }, async getWorkItemRaw() { return null; },
    async sessionClaim() { return { claim: { repos: [] } as unknown as api.SessionClaim, work_item: { ...item, lane_pin: old as api.LanePin } }; },
  }), lanes });
  assert.deepEqual((await claims.claim(item.id)).pin, old);
  assert.equal(await readFile(join(lane, 'work.md'), 'utf8'), 'first');
  claims.forget(item.id);
  await writeFile(join(lane, 'work.md'), 'damaged');
  await assert.rejects(claims.claim(item.id), { code: 'DAEMON-414', message: /cannot be restored on this host.*nothing is claimed/ });
});

test('adoption stages the pinned handoff and both carriers only for a new matching ticket', async t => {
  const root = await mkdtemp(join(tmpdir(), 'adopt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const src = join(root, 'source');
  await mkdir(src);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Example', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: src, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  await writeFile(join(src, 'run.json'), JSON.stringify({ wi: 'original', lane: { lane_pin: pin }, step: 'sync', status: 'active' }));
  await writeFile(join(src, 'handoffs.jsonl'), JSON.stringify({ step: 'sync', status: 'done', body: 'ready' }) + '\n');
  git('add', '.');
  git('commit', '-qm', 'run');
  const head = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/pf-task/src', head);
  git('commit', '--allow-empty', '-qm', 'wip');
  const wip = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/pf-wip/src', wip);
  const bundle = join(root, 'chain.bundle');
  git('bundle', 'create', bundle, '--all');
  let current = { ...item, content: '' };
  const claims = laneClaims(options(root, {
    async getWorkItem() { return current; },
    async getWorkItemRaw() { return Buffer.from(JSON.stringify(current)); },
    async sessionClaim() {
      return { claim: { repos: [{ name: 'src', url: src }] } as api.SessionClaim, work_item: { ...current, lane_pin: pin } };
    },
  }));
  await assert.rejects(claims.adopt(item.id, 'relative.bundle'), /DAEMON-400/);
  current = { ...current, attrs: { events: [{ type: 'session_claimed' }] } };
  await assert.rejects(claims.adopt(item.id, bundle), /ADOPT_NOT_IN_PREPARATION/);
  current = { ...current, attrs: null, bundle_name: 'different' };
  await assert.rejects(claims.adopt(item.id, bundle), /ADOPT_LANE_MISMATCH/);
  current = { ...current, bundle_name: pin.name };
  const staged = await claims.adopt(item.id, bundle);
  assert.deepEqual(staged.steps_done, ['sync']);
  assert.equal(staged.source_work_item, 'original');
  assert.deepEqual(staged.task_refs, ['src']);
  assert.deepEqual(staged.wip_refs, ['src']);
  await rm(bundle);
  const adopted = await claims.claim(item.id);
  assert.deepEqual(adopted.repos, [{ name: 'src', source: src, target: 'main', adopt: head, wip }]);
  assert.equal(adopted.content, '');
});

test('lanes whose script declares an exclusive or unprovided action are refused before claiming at AIHub', async t => {
  const root = await mkdtemp(join(tmpdir(), 'claim-actions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let sessionClaims = 0;
  for (const [label, action, pattern] of [
    ['exclusive', 'merge', /merge.*独占/],
    ['unprovided', 'notify', /notify.*没有提供/],
  ] as const) {
    const badHeader: LaneHeader = {
      lane: 'demo',
      format: 1,
      summary: 'bad script action',
      steps: [{ id: 'send', run: 'scripts/send.ts', budget: '5m', actions: [action] }],
    };
    const opts = options(root, {
      async getWorkItem() { return item; },
      async getWorkItemRaw() { return Buffer.from(JSON.stringify(item)); },
      async sessionClaim() {
        sessionClaims++;
        assert.fail(`must not claim for ${label} script action`);
      },
    });
    const claims = laneClaims({
      ...opts,
      lanes: {
        read: async () => ({ header: badHeader, pin }),
        snapshot: async () => ({ header: badHeader, pin }),
        frozen: async () => ({ header: badHeader, pin }),
      },
    });
    await assert.rejects(claims.submit(item.id), pattern, `submit ${label}`);
    await assert.rejects(claims.claim(item.id), pattern, `claim ${label}`);
    assert.equal(sessionClaims, 0, label);
    assert.deepEqual(claims.pending(), [], label);
  }
});
