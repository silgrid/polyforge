// realgit.test.ts — the close and the pause against D3b's real capsule git (polyforge#286 dev.29 D1d): the rig's
// git seams are put back to packages/execution/src/gitops, the capsule is a real external-git-dir worktree and the
// hub's bare repo a local path (Go: runtime_test.go's seal half of TestStartStopEndToEnd, v15_session_test.go
// TestPauseCloseRetainsRecord's push). The scene's clone and materialize stay the rig's (D1f).

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { adoptCommit, commitPush, hasCommit, head, push } from '../../../execution/src/gitops/index.ts';
import { FinishBlocked, FinishPaused, FinishWrapped, RTFinished, coreSeams, stop } from '@polyforge/pf-engine/runtime/core';
import { StatePaused, jobOf, loadState } from '@polyforge/pf-engine/runtime/state';
import { installOldAgent, newTestRuntime, seedJob, type Rig } from './helpers.ts';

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

/** A seeded RUNNING job whose capsule is a real worktree with its git-dir outside and a bare hub repo at its remote. */
async function realCapsule(rig: Rig, wi: string, remote: 'bare' | 'missing'): Promise<{ bare: string }> {
  const j = await seedJob(rig, wi);
  const bare = join(rig.dir, 'hub', wi + '.git');
  if (remote === 'bare') {
    await mkdir(dirname(bare), { recursive: true });
    git('init', '--bare', '-q', bare);
    git('--git-dir', bare, 'config', 'receive.advertisePushOptions', 'true');
    git('--git-dir', bare, 'config', 'receive.shallowUpdate', 'true');
    git('--git-dir', bare, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  }
  await mkdir(dirname(j.git.gitDir), { recursive: true });
  git('init', '-q', '--initial-branch=main', '--separate-git-dir=' + j.git.gitDir, j.capsuleDir);
  j.git.remoteURL = bare;
  await writeFile(join(j.capsuleDir, 'work.txt'), 'done\n');
  installOldAgent(j);
  return { bare };
}

function realGitSeams(): () => void {
  const saved = { ...coreSeams };
  Object.assign(coreSeams, { commitPush, push, head, hasCommit, adoptCommit });
  return () => Object.assign(coreSeams, saved);
}

async function withIdentity<T>(fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(identity).map((k) => [k, process.env[k]]));
  Object.assign(process.env, identity);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('real git: a wrapped close commits the capsule and its seal push lands on the hub bare', { timeout: 60_000 }, async () => {
  const rig = await newTestRuntime();
  const restore = realGitSeams();
  try {
    await withIdentity(async () => {
      const wi = 'wi_real_wrap';
      const { bare } = await realCapsule(rig, wi, 'bare');
      await stop(rig.r, null, wi, FinishWrapped);
      assert.equal(rig.hub.lastEnd()?.status, 'done');
      assert.equal(git('--git-dir', bare, 'log', '-1', '--format=%s', 'main').trim(), 'seal: wrapped');
      assert.ok(git('--git-dir', bare, 'ls-tree', '--name-only', 'main').split('\n').includes('work.txt'));
      assert.equal(jobOf(rig.r, wi), null);
      assert.equal(rig.toOB.drain().at(-1)?.reason, FinishWrapped);
    });
  } finally {
    restore();
    await rig.cleanup();
  }
});

test('real git: a seal push that cannot land degrades the wrap to blocked, carrying the local head and one push_failed', { timeout: 60_000 }, async () => {
  const rig = await newTestRuntime();
  const restore = realGitSeams();
  try {
    await withIdentity(async () => {
      const wi = 'wi_real_nopush';
      await realCapsule(rig, wi, 'missing');
      await stop(rig.r, null, wi, FinishWrapped);
      const j = rig.hub.lastEnd()!;
      assert.equal(j.status, 'parked');
      const local = git('--git-dir', join(rig.r.cfg.dataDir ?? '', 'git', wi + '.git'), 'rev-parse', 'HEAD').trim();
      assert.equal(j.head_sha, local, 'the blocked close carries the committed local head');
      assert.equal(rig.events.filter((e) => e.kind === 'push_failed').length, 1);
      assert.equal(rig.events.find((e) => e.kind === 'push_failed')!.body['phase'], 'seal');
      assert.deepEqual(rig.lc.wipSaves.at(-1), { wi, keep: true, chainOK: false });
      const fin = rig.toOB.drain().at(-1);
      assert.deepEqual([fin?.kind, fin?.reason], [RTFinished, FinishBlocked]);
    });
  } finally {
    restore();
    await rig.cleanup();
  }
});

test('real git: the pause commits and pushes the capsule and retains the record', { timeout: 60_000 }, async () => {
  const rig = await newTestRuntime();
  const restore = realGitSeams();
  try {
    await withIdentity(async () => {
      const wi = 'wi_real_pause';
      const { bare } = await realCapsule(rig, wi, 'bare');
      await stop(rig.r, null, wi, FinishPaused);
      assert.equal(git('--git-dir', bare, 'log', '-1', '--format=%s', 'main').trim(), 'seal: paused');
      assert.equal(jobOf(rig.r, wi)?.state, StatePaused);
      const recs = (await loadState(rig.r.statePath)).jobs ?? [];
      assert.deepEqual(recs.map((r) => [r!.state, r!.clean_pause, r!.agent_pid]), [[StatePaused, true, 0]]);
      assert.deepEqual(rig.lc.wipSaves.at(-1), { wi, keep: true, chainOK: true });
    });
  } finally {
    restore();
    await rig.cleanup();
  }
});
