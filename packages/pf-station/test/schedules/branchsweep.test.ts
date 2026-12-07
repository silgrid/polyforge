// branchsweep: the ticket branches a landed or long-canceled work item left on its repositories — listed by default,
// deleted only where the repository's own conf on its target branch says delete=true, compare-and-set on the judged
// head, one comment each. Real git against a file:// remote; the hub is a fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AihubError } from '@polyforge/pf-core/aihub';
import {
  ActionDeleted, ActionKept, ActionRefused, ActionWouldDelete, BranchSweep, BranchSweepConf, TicketBranchPrefix, gitRun, parseSweepConf,
  sweepProject, type GitRun, type SweepHub,
} from '../../src/schedules/branchsweep.ts';

const T = { timeout: 60_000 };
const DAY = 86_400_000;
const NOW = new Date('2026-12-20T00:00:00Z');
const iso = (t: number) => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');

function g(cwd: string, args: string[], when = NOW.getTime() - 30 * DAY): string {
  const stamp = iso(when);
  return execFileSync('git', args, {
    cwd,
    env: {
      PATH: process.env.PATH ?? '', HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@example.com',
      GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@example.com', GIT_AUTHOR_DATE: stamp, GIT_COMMITTER_DATE: stamp,
    },
    encoding: 'utf8',
  }).trim();
}

interface World {
  root: string;
  origin: string;
  work: string;
  dataDir: string;
  hub: FakeHub;
}

class FakeHub {
  items = new Map<string, { id: string; status: string; closed_at: string | null }>();
  comments: { id: string; body: string }[] = [];
  held = false;
  url = '';
  async getProject(_p: string): Promise<Buffer> {
    return Buffer.from(JSON.stringify({ name: 'alpha', repos: [{ name: 'app', url: this.url }, { name: 'nourl', url: '' }] }));
  }
  async getWorkItem(ref: string): Promise<any> {
    const it = this.items.get(ref);
    if (it === undefined) throw new AihubError('CORE-404', `work item ${ref}`);
    return it;
  }
  async addComment(id: string, req: any): Promise<Buffer | null> {
    this.comments.push({ id, body: req.body });
    return null;
  }
  async acquireLease(): Promise<any> {
    if (this.held) throw new AihubError('CORE-409', 'held', { text: '{"reason":"LEASE_HELD"}' } as any);
    return { token: 'tok' };
  }
  async renewLease(): Promise<any> {
    return {};
  }
  async releaseLease(): Promise<any> {
    return {};
  }
}

async function world(t: any): Promise<World> {
  const root = await mkdtemp(join(tmpdir(), 'pf-branchsweep-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const origin = join(root, 'origin.git');
  const work = join(root, 'work');
  await mkdir(origin);
  await mkdir(work);
  g(origin, ['init', '-q', '--bare', '-b', 'main']);
  g(work, ['init', '-q', '-b', 'main']);
  await writeFile(join(work, 'f'), 'base\n');
  g(work, ['add', '-A']);
  g(work, ['commit', '-q', '-m', 'base']);
  const branch = async (name: string, when: number) => {
    g(work, ['checkout', '-q', '-b', name, 'main']);
    await writeFile(join(work, name.replace(/\//g, '_')), name + '\n');
    g(work, ['add', '-A']);
    g(work, ['commit', '-q', '-m', name], when);
    g(work, ['checkout', '-q', 'main']);
  };
  const old = NOW.getTime() - 20 * DAY;
  await branch('polyforge/alpha-1', old); // done, merged
  g(work, ['merge', '-q', '--no-ff', '-m', 'Merge alpha#1', 'polyforge/alpha-1']);
  await branch('polyforge/alpha-2', old); // done, not merged
  await branch('polyforge/alpha-3', old); // canceled 8 days ago
  await branch('polyforge/alpha-4', old); // canceled 3 days ago
  await branch('polyforge/alpha-5', NOW.getTime() - 2 * DAY); // canceled 8 days ago, pushed since
  await branch('polyforge/alpha-6', old); // running
  await branch('polyforge/alpha-7', old); // no such work item
  await branch('polyforge/beta-1', old); // another project
  await branch('feature/x', old); // not a ticket branch
  g(work, ['push', '-q', `file://${origin}`, '--all']);
  const hub = new FakeHub();
  hub.url = `file://${origin}`;
  const at = (days: number) => iso(NOW.getTime() - days * DAY);
  hub.items.set('alpha#1', { id: 'wi_1', status: 'done', closed_at: at(1) });
  hub.items.set('alpha#2', { id: 'wi_2', status: 'done', closed_at: at(1) });
  hub.items.set('alpha#3', { id: 'wi_3', status: 'canceled', closed_at: at(8) });
  hub.items.set('alpha#4', { id: 'wi_4', status: 'canceled', closed_at: at(3) });
  hub.items.set('alpha#5', { id: 'wi_5', status: 'canceled', closed_at: at(8) });
  hub.items.set('alpha#6', { id: 'wi_6', status: 'running', closed_at: null });
  return { root, origin, work, dataDir: join(root, 'data'), hub };
}

function remoteBranches(w: World): string[] {
  return g(w.origin, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/']).split('\n').sort();
}

const deps = (w: World, git?: GitRun) => ({ dataDir: w.dataDir, hub: w.hub as unknown as SweepHub, log: () => {}, now: () => NOW, git });

test('without the conf nothing is deleted: the landed and the long-canceled branches are listed, the rest kept with a reason', T, async (t) => {
  const w = await world(t);
  const before = remoteBranches(w);
  const r = await sweepProject(deps(w), 'alpha');
  assert.deepEqual(r.errors, []);
  const by = Object.fromEntries(r.items.map((x) => [x.branch, x]));
  assert.deepEqual(Object.keys(by).sort(), ['polyforge/alpha-1', 'polyforge/alpha-2', 'polyforge/alpha-3', 'polyforge/alpha-4', 'polyforge/alpha-5', 'polyforge/alpha-6', 'polyforge/alpha-7']);
  assert.equal(by['polyforge/alpha-1']!.action, ActionWouldDelete);
  assert.equal(by['polyforge/alpha-3']!.action, ActionWouldDelete);
  assert.match(by['polyforge/alpha-1']!.why, /no delete=true/);
  for (const [b, why] of [
    ['polyforge/alpha-2', /not in main/],
    ['polyforge/alpha-4', /less than 7 days/],
    ['polyforge/alpha-5', /after the cancel/],
    ['polyforge/alpha-6', /is running/],
    ['polyforge/alpha-7', /no such work item/],
  ] as const) {
    assert.equal(by[b]!.action, ActionKept, b);
    assert.match(by[b]!.why, why, b);
  }
  assert.deepEqual(remoteBranches(w), before);
  assert.deepEqual(w.hub.comments, []);
  const onDisk = JSON.parse(await readFile(join(w.dataDir, 'branch-sweep', 'alpha.json'), 'utf8'));
  assert.equal(onDisk.items.length, 7);
});

test('delete=true on the target branch deletes the two, comments once each with the head to push back; a second run finds nothing', T, async (t) => {
  const w = await world(t);
  await mkdir(join(w.work, '.polyforge'), { recursive: true });
  await writeFile(join(w.work, BranchSweepConf), '# the repository lets the sweep delete\ndelete=true\n');
  g(w.work, ['add', '-A']);
  g(w.work, ['commit', '-q', '-m', 'sweep conf']);
  g(w.work, ['push', '-q', `file://${w.origin}`, 'main']);
  const heads = Object.fromEntries(g(w.origin, ['for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads/']).split('\n').map((l) => l.split(' ')));
  const r = await sweepProject(deps(w), 'alpha');
  assert.deepEqual(r.items.filter((x) => x.action === ActionDeleted).map((x) => x.branch).sort(), ['polyforge/alpha-1', 'polyforge/alpha-3']);
  const left = remoteBranches(w);
  assert.ok(!left.includes('polyforge/alpha-1') && !left.includes('polyforge/alpha-3'), left.join(' '));
  assert.ok(left.includes('polyforge/alpha-2') && left.includes('polyforge/beta-1') && left.includes('feature/x'));
  assert.deepEqual(w.hub.comments.map((c) => c.id).sort(), ['wi_1', 'wi_3']);
  const c1 = w.hub.comments.find((c) => c.id === 'wi_1')!.body;
  assert.ok(c1.includes(`git push origin ${heads['polyforge/alpha-1']}:refs/heads/polyforge/alpha-1`), c1);
  const again = await sweepProject(deps(w), 'alpha');
  assert.equal(again.items.filter((x) => x.action === ActionDeleted).length, 0);
  assert.equal(w.hub.comments.length, 2);
});

test('a push between the judgement and the delete refuses the delete: the branch stays, no comment', T, async (t) => {
  const w = await world(t);
  await mkdir(join(w.work, '.polyforge'), { recursive: true });
  await writeFile(join(w.work, BranchSweepConf), 'delete=true\n');
  g(w.work, ['add', '-A']);
  g(w.work, ['commit', '-q', '-m', 'sweep conf']);
  g(w.work, ['push', '-q', `file://${w.origin}`, 'main']);
  const racing: GitRun = async (cwd, args) => {
    if (args[0] === 'push' && args.at(-1) === ':refs/heads/polyforge/alpha-3') {
      g(w.work, ['checkout', '-q', 'polyforge/alpha-3']);
      await writeFile(join(w.work, 'late'), 'late\n');
      g(w.work, ['add', '-A']);
      g(w.work, ['commit', '-q', '-m', 'late']);
      g(w.work, ['push', '-q', `file://${w.origin}`, 'polyforge/alpha-3']);
      g(w.work, ['checkout', '-q', 'main']);
    }
    return gitRun(cwd, args);
  };
  const r = await sweepProject(deps(w, racing), 'alpha');
  const three = r.items.find((x) => x.branch === 'polyforge/alpha-3')!;
  assert.equal(three.action, ActionRefused);
  assert.ok(remoteBranches(w).includes('polyforge/alpha-3'));
  assert.deepEqual(w.hub.comments.map((c) => c.id), ['wi_1']);
});

test('a project whose sweep lock another host holds is not swept here', T, async (t) => {
  const w = await world(t);
  w.hub.held = true;
  await new BranchSweep({ ...deps(w), projects: () => ['alpha'] }).run();
  await assert.rejects(readFile(join(w.dataDir, 'branch-sweep', 'alpha.json')), /ENOENT/);
  w.hub.held = false;
  await new BranchSweep({ ...deps(w), projects: () => ['alpha'] }).run();
  assert.ok((await readFile(join(w.dataDir, 'branch-sweep', 'alpha.json'), 'utf8')).includes('polyforge/alpha-1'));
});

test('the conf: delete and canceled_days, anything else refused with its line', T, () => {
  assert.deepEqual(parseSweepConf(''), { delete: false, canceledDays: 7 });
  assert.deepEqual(parseSweepConf('# c\n\ndelete=true\ncanceled_days=0\n'), { delete: true, canceledDays: 0 });
  assert.throws(() => parseSweepConf('delete=yes'), /:1: "delete=yes" is neither/);
  assert.throws(() => parseSweepConf('delete=true\nkeep=all'), /:2:/);
});

test('the ticket branch prefix is the one the publish step names a branch with', T, async () => {
  const publish = await readFile(fileURLToPath(new URL('../../../../workflows/_shared/skills/publish.md', import.meta.url)), 'utf8');
  assert.ok(publish.includes('`' + TicketBranchPrefix + '<capsule directory name>`'), 'publish.md names the branch differently');
});
