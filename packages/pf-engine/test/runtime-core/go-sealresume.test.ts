// go-sealresume.test.ts — runtime.go's verifySealedHead over the REAL scene and git (polyforge#286 dev.29 D1d; Go:
// internal/polyforge/runtime/blocked_seal_resume_test.go, the cases D1f's handoff assigns to runtime.go): a blocked
// seal whose last push never landed continues on the sealing machine from the quarantined scene's head, and is
// refused (DAEMON-518) when no generation holds it.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { api } from '../../../contract/index.ts';
import { commitPush, head } from '../../../execution/src/gitops/index.ts';
import { FinishWrapped, gitDirFor, start, stop } from '@polyforge/pf-engine/runtime/core';
import { quarantinedGitDirs } from '../../../execution/src/runtime/scene/index.ts';
import { jobOf } from '@polyforge/pf-engine/runtime/state';
import { FakeHub, newTestRuntime, type Rig } from './helpers.ts';

const builtinWorkflows = fileURLToPath(new URL('../../../../workflows', import.meta.url));

function git(...args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Go's fakeHub with capsuleRepoBase: aihub creates the bare capsule repo at claim (EnsureBare). */
class BareHub extends FakeHub {
  base = '';
  override async sessionClaim(req: api.SessionClaimRequest) {
    const bare = join(this.base, this.canonicalID(req.work_item_id) + '.git');
    if (spawnSync('git', ['--git-dir', bare, 'rev-parse', '--git-dir']).status !== 0) {
      git('init', '--bare', '-q', bare);
      git('--git-dir', bare, 'config', 'receive.shallowUpdate', 'true');
      git('--git-dir', bare, 'config', 'receive.advertisePushOptions', 'true');
      git('--git-dir', bare, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    }
    return super.sessionClaim(req);
  }
}

const identity: Record<string, string> = {
  GIT_AUTHOR_NAME: 'pf-test',
  GIT_AUTHOR_EMAIL: 'pf-test@invalid',
  GIT_COMMITTER_NAME: 'pf-test',
  GIT_COMMITTER_EMAIL: 'pf-test@invalid',
  GIT_CONFIG_NOSYSTEM: '1',
};

async function realRig(): Promise<{ rig: Rig; hub: BareHub; restoreEnv: () => void }> {
  const saved = Object.fromEntries(Object.keys(identity).map((k) => [k, process.env[k]]));
  Object.assign(process.env, identity);
  const hub = new BareHub();
  hub.bundle = 'develop';
  const rig = await newTestRuntime({ workflowsDir: builtinWorkflows }, hub);
  rig.scene.restore();
  hub.base = join(rig.dir, 'capsule-remotes');
  await mkdir(hub.base, { recursive: true });
  rig.r.cfg.gitRemoteBase = hub.base;
  return {
    rig,
    hub,
    restoreEnv: () => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    },
  };
}

/** sealBlockedWithUnpushedWork (blocked_seal_resume_test.go): one published commit, then a wrap whose seal push the hub refuses. */
async function sealBlockedWithUnpushedWork(rig: Rig, hub: BareHub, wi: string): Promise<{ sealed: string; bare: string }> {
  await start(rig.r, null, wi, {});
  const j = jobOf(rig.r, wi)!;
  await writeFile(join(j.capsuleDir, 'pushed.txt'), 'published\n');
  const res = await commitPush(null, j.git, 'published step');
  assert.equal(res.err, null, `setup publish: ${res.err}`);
  const bare = join(hub.base, wi + '.git');
  const hook = join(bare, 'hooks', 'pre-receive');
  await writeFile(hook, '#!/bin/sh\necho refused >&2\nexit 1\n', { mode: 0o755 });
  await writeFile(join(j.capsuleDir, 'unpushed.txt'), 'work\n');
  await stop(rig.r, null, wi, FinishWrapped);
  const sealed = await head(j.git);
  const end = hub.lastEnd()!;
  assert.equal(end.status, 'parked');
  assert.equal(end.head_sha, sealed, 'the degraded close carries the local head');
  assert.notEqual(spawnSync('git', ['--git-dir', bare, 'cat-file', '-e', sealed + '^{commit}']).status, 0, 'setup: the sealed head never reached the hub');
  await unlink(hook);
  return { sealed, bare };
}

test('TestSameMachineBlockedResumeContinuesFromSealedHead', { timeout: 120_000 }, async () => {
  const { rig, hub, restoreEnv } = await realRig();
  try {
    const wi = 'wi_seal_same_machine';
    const { sealed, bare } = await sealBlockedWithUnpushedWork(rig, hub, wi);
    await start(rig.r, null, wi, {});
    const j = jobOf(rig.r, wi)!;
    assert.equal(await head(j.git), sealed, 'the resumed capsule continues from the sealed head');
    await stat(join(j.capsuleDir, 'unpushed.txt'));
    assert.ok((await quarantinedGitDirs(j.git.gitDir)).length > 0, 'the quarantined scene stays on disk');
    await stop(rig.r, null, wi, FinishWrapped);
    assert.equal(hub.lastEnd()?.status, 'done');
    const main = git('--git-dir', bare, 'rev-parse', 'refs/heads/main').trim();
    assert.equal(spawnSync('git', ['--git-dir', bare, 'merge-base', '--is-ancestor', sealed, main]).status, 0, 'the hub chain carries the sealed head');
  } finally {
    restoreEnv();
    await rig.cleanup();
  }
});

test('TestSameMachineBlockedResumeWithoutSealedCommitIsRefused', { timeout: 120_000 }, async () => {
  const { rig, hub, restoreEnv } = await realRig();
  try {
    const wi = 'wi_seal_same_machine_lost';
    const { sealed, bare } = await sealBlockedWithUnpushedWork(rig, hub, wi);
    await rm(gitDirFor(rig.r, wi), { recursive: true, force: true });
    await assert.rejects(start(rig.r, null, wi, {}), /DAEMON-518/);
    assert.equal(hub.lastEnd()?.status, 'parked', 'the refused claim ends blocked');
    assert.equal(hub.seals.get(wi)?.sealed_head, sealed, 'the refusal keeps the seal');
    hub.seals.delete(wi); // pf answer --accept-lost-work: the door clears the seal
    await start(rig.r, null, wi, {});
    const j = jobOf(rig.r, wi)!;
    assert.equal(await head(j.git), git('--git-dir', bare, 'rev-parse', 'refs/heads/main').trim(), 'the accepted-loss continue starts from the hub head');
    await assert.rejects(stat(join(j.capsuleDir, 'unpushed.txt')), 'the abandoned work is not in the capsule');
  } finally {
    restoreEnv();
    await rig.cleanup();
  }
});
