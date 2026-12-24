import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type LaneHeader, type LanePin } from '@polyforge/contract';
import { type api } from '@polyforge/contract/host';
import { Guard, Slots, laneClaims, revalidation, type LaneClaimOptions } from '../../src/index.ts';
import { world } from '../tools/world.ts';

const pin: LanePin = { name: 'demo', source: 'workspace', version: 0, hash: 'sha256:' + 'c'.repeat(64) };
const header: LaneHeader = { lane: 'demo', format: 1, summary: 'test', acceptance: 'none', steps: [{ id: 'sync', run: 'tool:sync' }] };
const ticket = (id: string, seq: number) => ({ id, project: 'alpha', bundle_name: 'demo', status: 'ready', content: '', seq }) as api.WorkItem;

function fixture(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'capsule-place-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'data', 'capsules'), workspace = join(base, 'ws'), capsules = join(workspace, 'capsules');
  mkdirSync(root, { recursive: true });
  mkdirSync(workspace);
  const items = new Map([ticket('wi_a', 3), ticket('wi_b', 4)].map(item => [item.id, item]));
  const options: LaneClaimOptions = {
    root, machineID: 'here', settings: () => ({}), workspace: () => workspace,
    contentFactsOf: () => ({ acceptance: true, analysis: true }),
    hub: {
      async getWorkItem(id) { return items.get(id)!; }, async getWorkItemRaw() { return null; },
      async sessionClaim(req) { return { claim: { repos: [] } as unknown as api.SessionClaim, work_item: { ...items.get(req.work_item_id)!, lane_pin: req.lane_pin } }; },
    },
    lanes: {
      read: async () => ({ header, pin }), frozen: async () => { throw new Error('nothing frozen here'); },
      async snapshot(_name, dir) { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'LANE.md'), 'frozen'); return { header, pin }; },
    },
  };
  return { root, workspace, capsules, claims: laneClaims(options) };
}
const identity = (dir: string) => JSON.parse(readFileSync(join(dir, 'capsule.json'), 'utf8'));

test('a submitted ticket has its capsule in the workspace under its project and number, and the claim freezes the lane there', async t => {
  const { root, capsules, claims } = fixture(t), dir = join(capsules, 'alpha-3');
  await claims.submit('wi_a', ['pi:explicit']);
  assert.equal(readlinkSync(join(root, 'wi_a')), dir);
  assert.deepEqual(identity(dir), { work_item_id: 'wi_a', project: 'alpha' });
  assert.ok(existsSync(join(dir, 'submit-models.json')));
  await claims.claim('wi_a');
  assert.equal(readFileSync(join(dir, 'lane/LANE.md'), 'utf8'), 'frozen');
  await claims.claim('wi_b');
  assert.equal(readlinkSync(join(root, 'wi_b')), join(capsules, 'alpha-4'), 'a claim nobody submitted places its capsule itself');
  assert.deepEqual(readdirSync(capsules).sort(), ['alpha-3', 'alpha-4']);
});

test('a directory that holds something else keeps its name and content; the ticket takes the next free one', async t => {
  const { root, capsules, claims } = fixture(t);
  for (const [name, file, text] of [['alpha-3', 'capsule.json', '{"work_item_id":"wi_other"}'], ['alpha-3-2', 'notes.md', 'mine'],
    // A former scene of the same ticket that no link names: its checkouts can hold work nothing else has.
    ['alpha-4', 'capsule.json', '{"work_item_id":"wi_b"}'], ['alpha-4', 'repos/r/kept.txt', 'work'],
    ['alpha-4-2', 'capsule.json', '{"work_']] as const) {
    mkdirSync(dirname(join(capsules, name, file)), { recursive: true });
    writeFileSync(join(capsules, name, file), text);
  }
  for (const wi of ['wi_a', 'wi_a', 'wi_b']) await claims.submit(wi);
  assert.equal(readlinkSync(join(root, 'wi_a')), join(capsules, 'alpha-3-3'));
  assert.equal(readlinkSync(join(root, 'wi_b')), join(capsules, 'alpha-4-3'));
  assert.deepEqual(readdirSync(join(capsules, 'alpha-4')).sort(), ['capsule.json', 'repos']);
  assert.deepEqual(readdirSync(join(capsules, 'alpha-3')), ['capsule.json']);
  assert.equal(identity(join(capsules, 'alpha-3')).work_item_id, 'wi_other');
  assert.equal(readFileSync(join(capsules, 'alpha-3-2/notes.md'), 'utf8'), 'mine');
  assert.deepEqual(readdirSync(capsules).sort(), ['alpha-3', 'alpha-3-2', 'alpha-3-3', 'alpha-4', 'alpha-4-2', 'alpha-4-3']);
});

test('a placement killed at any point goes on with the same directory', async t => {
  for (const left of [undefined, '{"work_item_id":"wi_a","project":"alpha"}']) {
    const { root, capsules, claims } = fixture(t), dir = join(capsules, 'alpha-3');
    mkdirSync(dir, { recursive: true });
    if (left !== undefined) writeFileSync(join(dir, 'capsule.json'), left);
    await claims.submit('wi_a');
    assert.equal(readlinkSync(join(root, 'wi_a')), dir, `left ${left}`);
    assert.deepEqual(identity(dir), { work_item_id: 'wi_a', project: 'alpha' });
    assert.deepEqual(readdirSync(capsules), ['alpha-3']);
  }
});

test('a capsule that lives in the data directory stays there', async t => {
  const { root, capsules, claims } = fixture(t), dir = join(root, 'wi_a');
  mkdirSync(dir);
  await claims.submit('wi_a', ['pi:explicit']);
  await claims.claim('wi_a');
  assert.ok(lstatSync(dir).isDirectory());
  assert.ok(existsSync(join(dir, 'lane/LANE.md')) && existsSync(join(dir, 'submit-models.json')));
  assert.ok(!existsSync(capsules));
});

test('a link whose directory is gone is replaced, in the workspace the project has now', async t => {
  const { root, workspace, capsules, claims } = fixture(t);
  symlinkSync(join(workspace, 'moved-away/capsules/alpha-3'), join(root, 'wi_a'));
  await claims.submit('wi_a');
  assert.equal(readlinkSync(join(root, 'wi_a')), join(capsules, 'alpha-3'));
});

test('a restart recovers linked capsules and those in the data directory; one lost to another host is set aside where it was', async t => {
  const { root, capsules, claims } = fixture(t);
  await claims.claim('wi_a');
  mkdirSync(join(root, 'wi_old'));
  const options = { root, hub: 'local', slots: new Slots({ job: 4, task: 1, heavy: 1 }), bus: { publish() {} }, stepTimeoutMs: 60_000,
    stop: async () => {}, pendingwrites: { enqueue: async () => {} } };
  const first = new Guard(options);
  const lane = { project: 'alpha', header, repos: [{ name: 'r', dir: '/elsewhere' }] };
  for (const wi of ['wi_a', 'wi_old']) await first.open(wi, lane, {});
  await first.close();
  const guard = new Guard(options);
  t.after(() => guard.close());
  await guard.recover();
  assert.deepEqual(guard.list().map(run => run.wi).sort(), ['wi_a', 'wi_old']);
  const repo = (wi: string) => (guard.get(wi).lane.repos as { dir: string }[])[0]!.dir;
  assert.equal(repo('wi_a'), join(capsules, 'alpha-3/repos/r'));
  assert.equal(repo('wi_old'), join(root, 'wi_old/repos/r'));

  const checks = revalidation({ root, guard, claims: { sessionID: () => 'session', forget() {} }, log() {}, async lost() {},
    verify: async () => ({ matches: false, status: 'running' }) });
  assert.equal(await checks.verify(['wi_a', 'wi_old']), 2);
  const [aside, ...rest] = readdirSync(capsules);
  assert.match(aside!, /^alpha-3\.quarantined\.\d+$/);
  assert.deepEqual(rest, []);
  assert.ok(existsSync(join(capsules, aside!, 'ledger.jsonl')));
  assert.equal(lstatSync(join(root, 'wi_a'), { throwIfNoEntry: false }), undefined);
  assert.ok(readdirSync(root).some(name => name.startsWith('wi_old.quarantined.')));
  await claims.submit('wi_a');
  assert.equal(readlinkSync(join(root, 'wi_a')), join(capsules, 'alpha-3'));
});

test('a step works in the real directory and every path it is told is in it', async t => {
  const starts: { cwd: string; profile: { capsuleDir?: string; env: Record<string, string> } }[] = [];
  const w = world(t, { lane: 'develop', format: 1, summary: 'test', steps: [{ id: 'work', run: 'session', brief: 'work.md' }] }, {
    async claim() {
      mkdirSync(dir, { recursive: true });
      symlinkSync(dir, join(w.options.root, w.wi));
      return { project: 'p', lane: 'develop', settings: w.settings, repos: [{ name: 'r', source: w.remote, target: 'main', branch: 'task' }] };
    },
    sessions: { async start(_, input) { starts.push(input as never); return { id: 's' }; }, async resume() { return { id: 's' }; }, async deliver() {}, stop() {} },
  });
  const dir = join(w.root, 'ws/capsules/p-1');
  await w.start();
  assert.deepEqual(['capsule.json', 'lane', 'repos'].filter(name => !existsSync(join(dir, name))), []);
  await w.tools.call(w.owner, '/agent/start', { wi: w.wi, role: 'step', step: 'work' });
  const [{ cwd, profile }] = starts;
  assert.deepEqual([cwd, profile.capsuleDir, profile.env.PF_CAPSULE, profile.env.PF_LANE_DIR], [dir, dir, dir, join(dir, 'lane')]);
  const begun = await w.tools.call(w.worker, '/step/run', { phase: 'begin', argv: ['true'] } as never) as { cwd: string; path: string };
  assert.deepEqual([begun.cwd, begun.path], [dir, join(dir, 'artifacts/runs/1.log')]);
});
