// installedlane.test.ts — a claim runs the host's installed lane of the work item's name: a first claim pins it by
// content hash (the claim request's backfill); a pin whose hash differs here, or an earlier release's builtin or
// public pin, runs the installed lane as it is and records lane_changed; a name the host does not carry is refused
// before anything is claimed (WFC-123). Over the REAL capsule scene and git (as realscene.test.ts).

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { api } from '@polyforge/pf-core/contract';
import { laneDirHash } from '@polyforge/pf-core/workflow';
import { EvLaneChanged, RTStarted, start } from '@polyforge/pf-engine/runtime/core';
import { jobOf } from '@polyforge/pf-engine/runtime/state';
import { FakeHub, newTestRuntime, workItem, type Rig } from './helpers.ts';

const repoWorkflows = fileURLToPath(new URL('../../../../workflows', import.meta.url));
const T = { timeout: 120_000 };

function git(...args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

const identity: Record<string, string> = {
  GIT_AUTHOR_NAME: 'pf-test', GIT_AUTHOR_EMAIL: 'pf-test@invalid', GIT_COMMITTER_NAME: 'pf-test', GIT_COMMITTER_EMAIL: 'pf-test@invalid', GIT_CONFIG_NOSYSTEM: '1',
};

/** An installed tree: the repository's lanes, micro edited on this host. */
function installedTree(): string {
  const root = join(fs.mkdtempSync(join(tmpdir(), 'installed-')), 'workflows');
  fs.cpSync(repoWorkflows, root, { recursive: true });
  fs.appendFileSync(join(root, 'micro', 'workflow.yaml'), '# edited on this host\n');
  return root;
}

async function claimRig(wi: string, item: Partial<api.WorkItem>, workflowsDir: string): Promise<{ rig: Rig; hub: FakeHub; done: () => Promise<void> }> {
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
  return {
    rig, hub,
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

test('no pin: the first claim runs the installed lane and pins its content hash', T, async () => {
  const root = installedTree();
  const wi = 'wi_first';
  const cr = await claimRig(wi, { bundle_name: 'micro' }, root);
  try {
    await start(cr.rig.r, null, wi, {});
    assert.equal(cr.rig.toOB.drain().at(-1)?.kind, RTStarted);
    const hash = laneDirHash(join(root, 'micro'));
    assert.deepEqual(cr.hub.claims[0]!.lane_pin, { source: 'installed', name: 'micro', hash });
    const capDir = jobOf(cr.rig.r, wi)!.capsuleDir;
    assert.equal(laneDirHash(join(capDir, 'workflows', 'micro')), hash, 'the capsule carries this host\'s edited lane');
    const marker = JSON.parse(await readFile(join(capDir, 'sync', 'materialized.json'), 'utf8')) as { source: string };
    assert.equal(marker.source, 'installed');
    assert.deepEqual(cr.rig.events.filter((e) => e.kind === EvLaneChanged), []);
  } finally {
    await cr.done();
    fs.rmSync(join(root, '..'), { recursive: true, force: true });
  }
});

for (const [name, pin, before] of [
  ['an installed pin of another hash', { source: 'installed', name: 'micro', hash: 'sha256:' + 'ab'.repeat(32) }, 'sha256:' + 'ab'.repeat(32)],
  ["an earlier release's builtin pin", { source: 'builtin', name: 'micro' }, 'builtin:micro'],
  ["an earlier release's public pin", { source: 'public', name: 'micro', version: 3, hash: 'sha256:' + 'cd'.repeat(32) }, 'public:micro@v3'],
] as const) {
  test(`${name} runs the installed lane of its name as it is here and records lane_changed`, T, async () => {
    const root = installedTree();
    const wi = 'wi_pinned';
    const cr = await claimRig(wi, { bundle_name: 'micro', lane_pin: pin as api.LanePin }, root);
    try {
      await start(cr.rig.r, null, wi, {});
      assert.equal(cr.rig.toOB.drain().at(-1)?.kind, RTStarted);
      assert.equal(cr.hub.claims[0]!.lane_pin, undefined, 'a pinned work item sends no backfill: its pin stays');
      const hash = laneDirHash(join(root, 'micro'));
      assert.equal(laneDirHash(join(jobOf(cr.rig.r, wi)!.capsuleDir, 'workflows', 'micro')), hash);
      const changed = cr.rig.events.filter((e) => e.kind === EvLaneChanged);
      assert.equal(changed.length, 1, JSON.stringify(cr.rig.events));
      assert.deepEqual([changed[0]!.body['before'], changed[0]!.body['after'], changed[0]!.body['source']], [before, hash, 'installed']);
    } finally {
      await cr.done();
      fs.rmSync(join(root, '..'), { recursive: true, force: true });
    }
  });
}

test('a pin of a lane this host does not install is refused before the claim (WFC-123), naming what to do', T, async () => {
  const root = installedTree();
  const wi = 'wi_missing';
  const cr = await claimRig(wi, { bundle_name: 'ghost', lane_pin: { source: 'builtin', name: 'ghost' } }, root);
  try {
    let e = await rejection(start(cr.rig.r, null, wi, {}));
    assert.match(e.message, /WFC-123 the work item's lane ghost is pinned to builtin:ghost, and this host's installed lanes \(.*\) have no ghost: create it on the workflows page or restore the factory lane of that name; nothing is claimed/);
    cr.hub.items.set(wi, workItem(wi, { bundle_name: 'ghost' }));
    e = await rejection(start(cr.rig.r, null, wi, {}));
    assert.match(e.message, /WFC-123 the work item's lane ghost is not in this daemon's lane set/);
    assert.equal(cr.hub.claimCount(), 0, 'nothing is claimed');
  } finally {
    await cr.done();
    fs.rmSync(join(root, '..'), { recursive: true, force: true });
  }
});
