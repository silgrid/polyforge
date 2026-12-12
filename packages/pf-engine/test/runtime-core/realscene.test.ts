// realscene.test.ts — the start → claim → materialize → dispatch (fake engine) → seal path over the REAL capsule
// scene (D1f) and capsule git (D3b): the rig's scene and git seams are put back, the hub's bare repo is a local
// path (Go: runtime_test.go TestStartStopEndToEnd, its capsule half; polyforge#286 dev.29 D1d).

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CapsuleJSON, DirRuntimeState, DirSession, DirWorkflows } from '../../../execution/src/capsule/index.ts';
import { FinishWrapped, RTFinished, RTStarted, start, stop } from '@polyforge/pf-engine/runtime/core';
import { jobOf, loadState } from '@polyforge/pf-engine/runtime/state';
import { FakeHub, newTestRuntime } from './helpers.ts';

const builtinWorkflows = fileURLToPath(new URL('../../../../workflows', import.meta.url));

function git(...args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

const identity: Record<string, string> = {
  GIT_AUTHOR_NAME: 'pf-test',
  GIT_AUTHOR_EMAIL: 'pf-test@invalid',
  GIT_COMMITTER_NAME: 'pf-test',
  GIT_COMMITTER_EMAIL: 'pf-test@invalid',
  GIT_CONFIG_NOSYSTEM: '1',
};

test('TestStartStopEndToEnd (real scene and git)', { timeout: 120_000 }, async () => {
  const saved = Object.fromEntries(Object.keys(identity).map((k) => [k, process.env[k]]));
  Object.assign(process.env, identity);
  const hub = new FakeHub();
  hub.bundle = 'develop'; // a built-in lane of the repository's workflows/ (Go's rig writes a demo-bundle)
  const rig = await newTestRuntime({ workflowsDir: builtinWorkflows }, hub);
  rig.scene.restore(); // the real prepareCapsule/materialize/sealReadOnly and gitops
  try {
    const wi = 'wi_e2e';
    const base = join(rig.dir, 'hub-git');
    rig.r.cfg.gitRemoteBase = base;
    const bare = join(base, wi + '.git');
    await mkdir(base, { recursive: true });
    // aihub creates the bare repo at claim (its EnsureBare: push options, shallow updates, HEAD on main)
    git('init', '--bare', '-q', bare);
    git('--git-dir', bare, 'config', 'receive.advertisePushOptions', 'true');
    git('--git-dir', bare, 'config', 'receive.shallowUpdate', 'true');
    git('--git-dir', bare, 'symbolic-ref', 'HEAD', 'refs/heads/main');

    await start(rig.r, null, wi, {});
    const started = rig.toOB.drain();
    assert.deepEqual([started.at(-1)?.kind, started.at(-1)?.spawn_n], [RTStarted, 1]);
    const j = jobOf(rig.r, wi)!;
    const capDir = join(rig.ws, 'capsules', wi);
    assert.equal(j.capsuleDir, capDir);
    // the capsule layout is materialized, its git-dir external (.git a pointer file)
    for (const rel of [CapsuleJSON, '.gitignore', DirWorkflows, DirRuntimeState, DirSession]) {
      await stat(join(capDir, rel));
    }
    const idn = JSON.parse(await readFile(join(capDir, CapsuleJSON), 'utf8')) as { work_item_id?: string };
    assert.equal(idn.work_item_id, wi);
    assert.ok((await stat(join(capDir, '.git'))).isFile(), 'the capsule .git is a pointer file');
    assert.ok((await stat(j.git.gitDir)).isDirectory(), 'the external git-dir exists');
    assert.equal((await loadState(rig.r.statePath)).jobs?.length, 1);

    await writeFile(join(capDir, 'final.txt'), 'done\n');
    await stop(rig.r, null, wi, FinishWrapped);
    const fin = rig.toOB.drain();
    assert.deepEqual([fin.at(-1)?.kind, fin.at(-1)?.reason], [RTFinished, FinishWrapped]);
    assert.equal(hub.endCount(), 2);
    assert.equal(hub.lastEnd()?.status, 'done');
    assert.equal(git('--git-dir', bare, 'log', '-1', '--format=%s', 'main').trim(), 'seal: wrapped');
    assert.ok(git('--git-dir', bare, 'ls-tree', '--name-only', 'main').split('\n').includes('final.txt'), 'the final push landed');
    assert.equal(jobOf(rig.r, wi), null);
    assert.deepEqual((await loadState(rig.r.statePath)).jobs, []);
    // the sealed scene is read-only: dirs 0555, files 0444
    assert.equal((await stat(capDir)).mode & 0o777, 0o555);
    assert.equal((await stat(join(capDir, 'final.txt'))).mode & 0o777, 0o444);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rig.cleanup();
  }
});
