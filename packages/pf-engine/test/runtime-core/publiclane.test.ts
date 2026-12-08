// publiclane.test.ts — a claim runs the lane its pin names (polyforge#286 dev.31 REG-HOST; workflow-design §5.3):
// a public version fetched by content hash into the host's lane cache and materialized byte for byte, whatever the
// project installs now; a work item with no pin gets the one its lane set resolves (the claim request's backfill);
// a fetch that does not hash to the pin, a public pin named like a built-in lane and a built-in pin this release
// lacks are refused before anything is claimed; a public version loosening access keys this host has not confirmed
// ends the claim blocked before any capsule exists, and once confirmed the next start runs it. Over the REAL capsule
// scene and git (as realscene.test.ts).

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { encodeWorkflowArchive, workflowArchiveHash, type WorkflowArchiveFile } from '@polyforge/pf-core/aihub';
import type { api } from '@polyforge/pf-core/contract';
import {
  LaneCache, OfficialFile, buildOfficialSet, confirmLaneRelaxations, laneDirHash, unconfirmedRelaxations, relaxationKey, type Lane,
} from '@polyforge/pf-core/workflow';
import { RTStarted, checkBundle, refusedBundles, start } from '@polyforge/pf-engine/runtime/core';
import { PfError } from '@polyforge/pf-core/errors';
import { PublicLanes, looserKeys } from '@polyforge/pf-engine/runtime/scene';
import { jobOf } from '@polyforge/pf-engine/runtime/state';
import { FakeHub, newTestRuntime, workItem, type Rig } from './helpers.ts';

const builtinWorkflows = fileURLToPath(new URL('../../../../workflows', import.meta.url));
const T = { timeout: 120_000 };

function git(...args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

const identity: Record<string, string> = {
  GIT_AUTHOR_NAME: 'pf-test', GIT_AUTHOR_EMAIL: 'pf-test@invalid', GIT_COMMITTER_NAME: 'pf-test', GIT_COMMITTER_EMAIL: 'pf-test@invalid', GIT_CONFIG_NOSYSTEM: '1',
};

/** The micro lane renamed (an extra comment line makes another version). */
function laneFiles(name: string, extra = ''): WorkflowArchiveFile[] {
  const src = join(builtinWorkflows, 'micro');
  const out: WorkflowArchiveFile[] = [];
  for (const e of fs.readdirSync(src, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue;
    const rel = join(e.parentPath, e.name).slice(src.length + 1);
    let bytes: Uint8Array = fs.readFileSync(join(src, rel));
    if (rel === 'workflow.yaml') bytes = Buffer.from(Buffer.from(bytes).toString('utf8').replace(/^name: micro$/m, `name: ${name}`) + extra);
    out.push({ path: rel, bytes });
  }
  return out;
}

/** A registry: per project its installs, per hash its archive; every archive fetch recorded. */
class FakeRegistry {
  installs = new Map<string, api.WorkflowInstall[]>();
  archives = new Map<string, Uint8Array>();
  fetched: string[] = [];
  add(files: WorkflowArchiveFile[]): string {
    const a = encodeWorkflowArchive(files);
    const h = workflowArchiveHash(a);
    this.archives.set(h, a);
    return h;
  }
  /** project names the work items' project only: a lane installs for every project of the AIHub */
  install(_project: string, name: string, version: number, hash: string): void {
    this.installs.set(name, [{ name, kind: 'lane', version, content_hash: hash, installed_by: 'u', installed_at: '', status: 'active', latest_version: version }]);
  }
  async laneInstalls(): Promise<api.WorkflowInstallsList> {
    return { kind: 'lane', installs: [...this.installs.values()].flat() };
  }
  async workflowArchive(hash: string): Promise<Uint8Array> {
    this.fetched.push(hash);
    const a = this.archives.get(hash);
    if (a === undefined) throw new Error('CORE-404 no archive ' + hash);
    return a;
  }
}

interface PinRig {
  rig: Rig;
  hub: FakeHub;
  reg: FakeRegistry;
  cache: LaneCache;
  hostData: string;
  done: () => Promise<void>;
}

async function pinRig(wi: string, item: Partial<api.WorkItem>, make?: (o: ConstructorParameters<typeof PublicLanes>[0]) => PublicLanes, workflowsDir = builtinWorkflows): Promise<PinRig> {
  const saved = Object.fromEntries(Object.keys(identity).map((k) => [k, process.env[k]]));
  Object.assign(process.env, identity);
  const hub = new FakeHub();
  hub.bundle = item.bundle_name ?? '';
  hub.items.set(wi, workItem(wi, item));
  const rig = await newTestRuntime({ workflowsDir }, hub);
  rig.scene.restore();
  const base = join(rig.dir, 'hub-git');
  rig.r.cfg.gitRemoteBase = base;
  const bare = join(base, wi + '.git');
  await mkdir(base, { recursive: true });
  git('init', '--bare', '-q', bare);
  git('--git-dir', bare, 'config', 'receive.shallowUpdate', 'true');
  git('--git-dir', bare, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  const reg = new FakeRegistry();
  const hostData = join(rig.dir, 'host');
  const cache = new LaneCache(join(hostData, 'lanes'));
  const o = { hub: reg, cache, dataDir: hostData };
  rig.r.cfg.publicLanes = make ? make(o) : new PublicLanes(o);
  return {
    rig, hub, reg, cache, hostData,
    done: async () => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await rig.cleanup();
    },
  };
}

async function rejection(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  assert.fail('expected a rejection');
}

test('a public pin: the pinned version is fetched by hash and materialized byte for byte, whatever the project installs now', T, async () => {
  const wi = 'wi_pub';
  const v3 = laneFiles('pub-lane');
  const pr = await pinRig(wi, {});
  try {
    const h3 = pr.reg.add(v3);
    const h4 = pr.reg.add(laneFiles('pub-lane', '# v4\n'));
    pr.reg.install('proj', 'pub-lane', 4, h4); // the author published v4 and the project upgraded since
    const pin = { source: 'public', name: 'pub-lane', version: 3, hash: h3 };
    pr.hub.bundle = 'pub-lane';
    pr.hub.items.set(wi, workItem(wi, { bundle_name: 'pub-lane', lane_pin: pin }));
    await start(pr.rig.r, null, wi, {});
    assert.equal(pr.rig.toOB.drain().at(-1)?.kind, RTStarted);
    assert.equal(pr.hub.claims[0]!.lane_pin, undefined, 'a pinned work item sends no backfill');
    const capDir = jobOf(pr.rig.r, wi)!.capsuleDir;
    assert.equal(laneDirHash(join(capDir, 'workflows', 'pub-lane')), h3, 'the capsule carries the pinned version');
    const marker = JSON.parse(await readFile(join(capDir, 'sync', 'materialized.json'), 'utf8')) as { source: string; bundle_name: string };
    assert.deepEqual([marker.bundle_name, marker.source], ['pub-lane', 'public']);
    // the pinned version is fetched once (the installs' background read may prefetch v4; the claim never runs it)
    assert.equal(pr.reg.fetched.filter((x) => x === h3).length, 1);
    assert.equal(await pr.cache.has(h3, 'pub-lane'), true, 'cached for the next claim');
  } finally {
    await pr.done();
  }
});

test('no pin: the lane set resolves the installed version and the claim request carries it as the backfill', T, async () => {
  const wi = 'wi_backfill';
  const pr = await pinRig(wi, { bundle_name: 'pub-lane' });
  try {
    const h = pr.reg.add(laneFiles('pub-lane'));
    pr.reg.install('proj', 'pub-lane', 2, h);
    await start(pr.rig.r, null, wi, {});
    assert.deepEqual(pr.hub.claims[0]!.lane_pin, { source: 'public', name: 'pub-lane', version: 2, hash: h });
    assert.equal(laneDirHash(join(jobOf(pr.rig.r, wi)!.capsuleDir, 'workflows', 'pub-lane')), h);
  } finally {
    await pr.done();
  }
  const wb = 'wi_backfill_builtin';
  const pb = await pinRig(wb, { bundle_name: 'develop' });
  try {
    await start(pb.rig.r, null, wb, {});
    assert.deepEqual(pb.hub.claims[0]!.lane_pin, { source: 'builtin', name: 'develop' });
  } finally {
    await pb.done();
  }
});

test('refused before the claim: an archive that does not hash to the pin, a public pin named like a built-in lane, a built-in pin this release lacks', T, async () => {
  const wi = 'wi_bad';
  const pr = await pinRig(wi, {});
  try {
    const real = pr.reg.add(laneFiles('pub-lane'));
    const forged = 'sha256:' + 'ab'.repeat(32);
    pr.reg.archives.set(forged, pr.reg.archives.get(real)!); // AIHub answers other bytes for the pinned hash
    pr.hub.items.set(wi, workItem(wi, { bundle_name: 'pub-lane', lane_pin: { source: 'public', name: 'pub-lane', version: 1, hash: forged } }));
    let e = await rejection(start(pr.rig.r, null, wi, {}));
    assert.match(e.message, /refused the claim before it was made/);
    assert.match(e.message, /hashes to sha256:[0-9a-f]{64}, not the pinned/);
    assert.equal(pr.hub.claimCount(), 0, 'nothing is claimed');
    assert.equal(await pr.cache.has(forged, 'pub-lane'), false, 'nothing is cached');

    pr.hub.items.set(wi, workItem(wi, { bundle_name: 'develop', lane_pin: { source: 'public', name: 'develop', version: 1, hash: real } }));
    e = await rejection(start(pr.rig.r, null, wi, {}));
    assert.match(e.message, /WFC-123 .*pinned to public:develop@v1.*ships a built-in lane named develop/);

    pr.hub.items.set(wi, workItem(wi, { bundle_name: 'pub-lane', lane_pin: { source: 'builtin', name: 'pub-lane' } }));
    pr.reg.install('proj', 'pub-lane', 1, real); // installed, but the pin says built-in
    e = await rejection(start(pr.rig.r, null, wi, {}));
    assert.match(e.message, /WFC-123 .*pinned to builtin:pub-lane, and this host's release ships no such lane/);
    assert.equal(pr.hub.claimCount(), 0);
  } finally {
    await pr.done();
  }
});

/** A Bundle's workflows dir: the shipped tree less every lane directory, with the official set of the shipped lanes. */
function lanelessWorkflows(): string {
  const root = join(fs.mkdtempSync(join(tmpdir(), 'laneless-')), 'workflows');
  fs.cpSync(builtinWorkflows, root, { recursive: true });
  for (const e of fs.readdirSync(root, { withFileTypes: true })) if (e.isDirectory() && !e.name.startsWith('_')) fs.rmSync(join(root, e.name), { recursive: true });
  fs.writeFileSync(join(root, OfficialFile), JSON.stringify(buildOfficialSet(builtinWorkflows, 'r')));
  return root;
}

test('a built-in pin on a host whose Bundle ships no lanes runs the installed official lane of its name; none installed refuses naming the market', T, async () => {
  const wi = 'wi_standin';
  const root = lanelessWorkflows();
  const pin = { source: 'builtin', name: 'micro' };
  const pr = await pinRig(wi, { bundle_name: 'micro', lane_pin: pin }, undefined, root);
  try {
    pr.hub.bundle = 'micro';
    const edited = pr.reg.add(laneFiles('micro', '# edited\n'));
    pr.reg.install('proj', 'micro', 1, edited);
    let e = await rejection(start(pr.rig.r, null, wi, {}));
    assert.match(e.message, /WFC-123 .*pinned to builtin:micro, .*install the official lane micro from the workflow market/);
    assert.equal(pr.hub.claimCount(), 0, 'a changed copy is no stand-in: nothing is claimed');

    const official = pr.reg.add(laneFiles('micro'));
    pr.reg.install('proj', 'micro', 2, official);
    await pr.rig.r.cfg.publicLanes!.refresh(); // the installs a later pass reads
    await start(pr.rig.r, null, wi, {});
    assert.equal(pr.rig.toOB.drain().at(-1)?.kind, RTStarted);
    assert.equal(pr.hub.claims[0]!.lane_pin, undefined, 'the pin stays as it was');
    const capDir = jobOf(pr.rig.r, wi)!.capsuleDir;
    assert.equal(laneDirHash(join(capDir, 'workflows', 'micro')), laneDirHash(join(builtinWorkflows, 'micro')), 'the capsule carries the official lane');
  } finally {
    await pr.done();
    fs.rmSync(join(root, '..'), { recursive: true, force: true });
  }
});

/** A PublicLanes whose versions loosen `fix.network=open` (the loader takes no access key before AUTH-STEP-KEY). */
class LooseLanes extends PublicLanes {
  readonly #dataDir: string;
  constructor(o: ConstructorParameters<typeof PublicLanes>[0]) {
    super(o);
    this.#dataDir = o.dataDir;
  }
  override async unconfirmed(_lane: Pick<Lane, 'steps'>, hash: string): Promise<string[]> {
    return unconfirmedRelaxations(this.#dataDir, hash, ['fix.network=open']);
  }
}

test('looser access keys: the claim ends blocked naming them before any capsule exists; confirmed on this host, the next start runs', T, async () => {
  const wi = 'wi_loose';
  const pr = await pinRig(wi, {}, (o) => new LooseLanes(o));
  try {
    const h = pr.reg.add(laneFiles('pub-lane'));
    pr.hub.bundle = 'pub-lane';
    pr.hub.items.set(wi, workItem(wi, { bundle_name: 'pub-lane', lane_pin: { source: 'public', name: 'pub-lane', version: 5, hash: h } }));
    const e = await rejection(start(pr.rig.r, null, wi, {}));
    assert.match(e.message, /public:pub-lane@v5 loosens access keys this host has not confirmed: fix\.network=open/);
    assert.match(e.message, /pf resume wi_loose/);
    assert.equal(pr.hub.claimCount(), 1, 'claimed');
    assert.equal(pr.hub.lastEnd()?.status, 'parked', 'then ended blocked');
    assert.match(pr.hub.lastEnd()?.note ?? '', /fix\.network=open/);
    assert.equal(fs.existsSync(join(pr.rig.ws, 'capsules', wi)), false, 'no capsule was made');
    assert.equal(jobOf(pr.rig.r, wi), null);

    await confirmLaneRelaxations(pr.hostData, { hash: h, name: 'pub-lane', version: 5, keys: ['fix.network=open'], by: 'operator' });
    await start(pr.rig.r, null, wi, {}); // pf resume's claim
    assert.equal(pr.rig.toOB.drain().at(-1)?.kind, RTStarted);
    assert.equal(laneDirHash(join(jobOf(pr.rig.r, wi)!.capsuleDir, 'workflows', 'pub-lane')), h);
  } finally {
    await pr.done();
  }
});

test('TestPF305ConfirmedWhileTheClaimIsOnTheWire: a confirmation written between the pre-claim check and the claim\'s answer is honored — the claim runs, never ends blocked on the stale verdict', T, async () => {
  const wi = 'wi_loose_race';
  const pr = await pinRig(wi, {}, (o) => new LooseLanes(o));
  try {
    const h = pr.reg.add(laneFiles('pub-lane'));
    pr.hub.bundle = 'pub-lane';
    pr.hub.items.set(wi, workItem(wi, { bundle_name: 'pub-lane', lane_pin: { source: 'public', name: 'pub-lane', version: 5, hash: h } }));
    // the pre-claim check runs unconfirmed; the claim then waits on the wire while this host confirms the keys
    const gate = pr.hub.hangCall('claim', wi);
    const started = start(pr.rig.r, null, wi, {});
    await gate.entered();
    await confirmLaneRelaxations(pr.hostData, { hash: h, name: 'pub-lane', version: 5, keys: ['fix.network=open'], by: 'operator' });
    gate.open();
    await started;
    assert.equal(pr.hub.claimCount(), 1, 'one claim');
    assert.equal(pr.hub.lastEnd(), null, `the claim was ended (${pr.hub.lastEnd()?.status}: ${pr.hub.lastEnd()?.note})`);
    assert.equal(pr.rig.toOB.drain().at(-1)?.kind, RTStarted);
    assert.equal(laneDirHash(join(jobOf(pr.rig.r, wi)!.capsuleDir, 'workflows', 'pub-lane')), h);
  } finally {
    await pr.done();
  }
});

test('looserKeys reads each step\'s declared access (summarizeLane): only network open is looser', { timeout: 10_000 }, () => {
  const lane = { steps: [{ id: 'fix', access: { network: 'open' } }, { id: 'review', access: { files: 'read-only' } }, { id: 'merge' }] } as unknown as Lane;
  assert.deepEqual(looserKeys(lane).map(relaxationKey), ['fix.network=open']);
  assert.deepEqual(looserKeys({ steps: [] } as unknown as Lane), []);
});

test('a pinned version this credential cannot read (AIHub 404): no pre-claim refusal; the claim ends blocked with the reason, no capsule', T, async () => {
  const wi = 'wi_hidden';
  const pr = await pinRig(wi, {});
  try {
    const hidden = 'sha256:' + 'ef'.repeat(32);
    pr.reg.workflowArchive = async (hash: string) => {
      pr.reg.fetched.push(hash);
      throw new PfError('CORE-404', 'workflow archive ' + hash);
    };
    pr.hub.bundle = 'pub-lane';
    pr.hub.items.set(wi, workItem(wi, { bundle_name: 'pub-lane', lane_pin: { source: 'public', name: 'pub-lane', version: 2, hash: hidden } }));
    await checkBundle(pr.rig.r, wi, 'proj', 'pub-lane', { source: 'public', name: 'pub-lane', version: 2, hash: hidden }); // the submit pre-check lets it through
    assert.equal((await refusedBundles(pr.rig.r, [['proj', 'pub-lane', { source: 'public', name: 'pub-lane', version: 2, hash: hidden }]])).size, 0, 'the drain claims it');
    const e = await rejection(start(pr.rig.r, null, wi, {}));
    assert.match(e.message, /the public workflow pub-lane@v2 \(sha256:(ef){32}\) is not readable with this machine's AIHub credential/);
    assert.equal(pr.hub.claimCount(), 1, 'claimed');
    assert.equal(pr.hub.lastEnd()?.status, 'parked', 'then ended blocked');
    assert.match(pr.hub.lastEnd()?.note ?? '', /not readable .*CORE-404.*nothing ran and the work item is blocked/);
    assert.equal(fs.existsSync(join(pr.rig.ws, 'capsules', wi)), false, 'no capsule was made');
  } finally {
    await pr.done();
  }
});

test('a workspace pin whose lane was edited since the bind: the first claim runs it as it stands and records lane_changed (bound → now)', T, async () => {
  const wi = 'wi_wsdrift';
  const pr = await pinRig(wi, {});
  try {
    const dir = join(pr.rig.ws, '.polyforge', 'workflows', 'mine');
    for (const f of laneFiles('mine')) {
      fs.mkdirSync(join(dir, f.path, '..'), { recursive: true });
      fs.writeFileSync(join(dir, f.path), f.bytes);
    }
    const bound = 'sha256:' + '0'.repeat(64); // the content the bind recorded; edited since
    pr.hub.bundle = 'mine';
    pr.hub.items.set(wi, workItem(wi, { bundle_name: 'mine', lane_pin: { source: 'workspace', name: 'mine', hash: bound } }));
    await start(pr.rig.r, null, wi, {});
    assert.equal(pr.rig.toOB.drain().at(-1)?.kind, RTStarted, 'it runs');
    const now = laneDirHash(dir);
    const ev = pr.rig.events.filter((e) => e.kind === 'lane_changed');
    assert.equal(ev.length, 1, JSON.stringify(pr.rig.events.map((e) => e.kind)));
    assert.deepEqual([ev[0]!.body['before'], ev[0]!.body['after'], ev[0]!.body['source']], [bound, now, 'workspace']);
    assert.equal(laneDirHash(join(jobOf(pr.rig.r, wi)!.capsuleDir, 'workflows', 'mine')), now, 'the snapshot is the lane as it stands');
  } finally {
    await pr.done();
  }
  // bound and current alike: no event
  const w2 = 'wi_wssame';
  const p2 = await pinRig(w2, {});
  try {
    const dir = join(p2.rig.ws, '.polyforge', 'workflows', 'mine');
    for (const f of laneFiles('mine')) {
      fs.mkdirSync(join(dir, f.path, '..'), { recursive: true });
      fs.writeFileSync(join(dir, f.path), f.bytes);
    }
    p2.hub.bundle = 'mine';
    p2.hub.items.set(w2, workItem(w2, { bundle_name: 'mine', lane_pin: { source: 'workspace', name: 'mine', hash: laneDirHash(dir) } }));
    await start(p2.rig.r, null, w2, {});
    assert.equal(p2.rig.events.filter((e) => e.kind === 'lane_changed').length, 0);
  } finally {
    await p2.done();
  }
});

test('a version the Bundle\'s official set names loosens nothing this host must confirm; a set that cannot be read trusts nothing', { timeout: 10_000 }, async () => {
  const lane = { steps: [{ id: 'fix', access: { network: 'open' } }] } as unknown as Lane;
  const dir = fs.mkdtempSync(join(tmpdir(), 'reghost-official-'));
  try {
    const workflowsDir = join(dir, 'workflows');
    fs.mkdirSync(workflowsDir);
    const lines: string[] = [];
    const pl = new PublicLanes({
      hub: { laneInstalls: async () => ({ kind: 'lane', installs: [] }), workflowArchive: async () => Buffer.alloc(0) },
      cache: new LaneCache(join(dir, 'lanes')), dataDir: dir, workflowsDir, log: (l) => lines.push(l),
    });
    const ours = `sha256:${'1'.repeat(64)}`;
    const theirs = `sha256:${'2'.repeat(64)}`;
    assert.deepEqual(await pl.unconfirmed(lane, ours), ['fix.network=open'], 'no set: nothing is official');
    fs.writeFileSync(join(workflowsDir, OfficialFile), JSON.stringify({ version: 1, release: 'r', lanes: [{ name: 'x', kind: 'lane', hash: ours, contract: 2 }], history: [] }));
    assert.deepEqual(await pl.unconfirmed(lane, ours), []);
    assert.deepEqual(await pl.unconfirmed(lane, theirs), ['fix.network=open']);
    fs.writeFileSync(join(workflowsDir, OfficialFile), '{');
    assert.deepEqual(await pl.unconfirmed(lane, ours), ['fix.network=open']);
    assert.ok(lines.some((l) => /official lane set is unreadable/.test(l)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the installs a synchronous reader sees are read at most once per TTL, a failing or 404 read included (an AIHub without the route)', { timeout: 10_000 }, async () => {
  for (const fail of [new PfError('CORE-404', 'no such route'), new Error('connect ECONNREFUSED'), new PfError('HTTP-404', '404 page not found')]) {
    let reads = 0;
    let now = 1_000_000;
    const dir = fs.mkdtempSync(join(tmpdir(), 'reghost-ttl-'));
    try {
      const pl = new PublicLanes({
        hub: { laneInstalls: async () => { reads++; throw fail; }, workflowArchive: async () => Buffer.alloc(0) },
        cache: new LaneCache(join(dir, 'lanes')),
        dataDir: dir,
        now: () => now,
      });
      for (let i = 0; i < 20; i++) {
        assert.deepEqual(pl.known(), []);
        await new Promise((r) => setImmediate(r));
      }
      assert.equal(reads, 1, `${fail.message}: one read within the TTL`);
      now += 61_000;
      pl.known();
      await new Promise((r) => setImmediate(r));
      assert.equal(reads, 2, `${fail.message}: read again after the TTL`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});
