// A task repo cloned with `git clone --shared` keeps its ancestor objects in another local store. Every object the carrier
// needs can be pulled in, so the repo is made self-contained and pushed, not refused.

import { bareRefSHA, mkBare, mkTaskCapsule, mustRun, run, setIdentity, taskOpts } from './helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DirRepos } from '../../src/gitops/layout.ts';
import { commitPush, type Opts } from '../../src/gitops/index.ts';
import { EventCarrierPushFailed, taskRefName } from '../../src/gitops/gitops.ts';

/** The task clone owns no objects but the agent's unpushed commit; it reads the rest from the workspace clone next to the capsule. */
function mkBorrowedTaskRepo(o: Opts, base: string, name: string): { repoDir: string; head: string; workspace: string } {
  const origin = path.join(base, 'origin', name);
  const r = run('git', 'init', '-q', '-b', 'main', origin);
  if (!r.ok) assert.fail(`task origin init: ${r.out}`);
  fs.writeFileSync(path.join(origin, 'hello.txt'), 'hello\n', { mode: 0o644 });
  mustRun('git', '-C', origin, 'add', '-A');
  mustRun('git', '-C', origin, 'commit', '-q', '-m', 'init');
  const workspace = path.join(base, 'workspace', name);
  mustRun('git', 'clone', '-q', origin, workspace);
  const repoDir = path.join(o.capsuleDir, DirRepos, name);
  mustRun('git', 'clone', '-q', '--shared', workspace, repoDir);
  fs.writeFileSync(path.join(repoDir, 'work.txt'), 'agent work\n', { mode: 0o644 });
  mustRun('git', '-C', repoDir, 'add', '-A');
  mustRun('git', '-C', repoDir, 'commit', '-q', '-m', 'repo work');
  // the precondition: an alternates file and no local pack
  try {
    fs.statSync(path.join(repoDir, '.git', 'objects', 'info', 'alternates'));
  } catch (err) {
    assert.fail(`the task repo is not borrowing objects (no alternates): ${String(err)}`);
  }
  const packDir = path.join(repoDir, '.git', 'objects', 'pack');
  const packs = fs.existsSync(packDir) ? fs.readdirSync(packDir).filter((f) => f.endsWith('.pack')) : [];
  assert.equal(packs.length, 0, `a borrow-only clone must not have local packs, found ${JSON.stringify(packs)}`);
  return { repoDir, head: mustRun('git', '-C', repoDir, 'rev-parse', 'HEAD').trim(), workspace };
}

test('TestCarrierSelfHealsBorrowedTaskRepo', { timeout: 120_000 }, async (t) => {
  setIdentity(t);
  const { o, base } = taskOpts(t, 'wi_alt1');
  mkBare(o.remoteURL, false);
  await mkTaskCapsule(o);
  const { repoDir, head, workspace } = mkBorrowedTaskRepo(o, base, 'demo-src');

  const kinds: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  o.eventSink = (kind, b) => {
    kinds.push(kind);
    bodies.push(b);
  };
  const { err } = await commitPush(null, o, 'boundary');
  if (err) assert.fail(`commitPush: ${err.message}`);
  const got = bareRefSHA(o.remoteURL, taskRefName('demo-src'));
  assert.ok(
    got.ok && got.sha === head,
    `carrier on the hub = ${JSON.stringify(got.sha)} (${got.ok}), want the borrowed repo's work head ${head} (events=${JSON.stringify(kinds)} bodies=${JSON.stringify(bodies)})`,
  );
  assert.equal(kinds.length, 0, `a self-contained carrier must raise nothing: ${JSON.stringify(kinds)} ${JSON.stringify(bodies)}`);
  assert.ok(
    !fs.existsSync(path.join(repoDir, '.git', 'objects', 'info', 'alternates')),
    'the task repo still borrows objects after the carrier push (alternates present)',
  );
  fs.rmSync(workspace, { recursive: true, force: true });
  const r = run('git', '-C', repoDir, 'fsck', '--connectivity-only');
  if (!r.ok) assert.fail(`the healed task repo still depends on the borrowed store: ${r.out}`);
});

test('TestCarrierRefusesBorrowedStoreItCannotSelfContain', { timeout: 120_000 }, async (t) => {
  setIdentity(t);
  const { o, base } = taskOpts(t, 'wi_alt2');
  mkBare(o.remoteURL, false);
  await mkTaskCapsule(o);
  const { workspace } = mkBorrowedTaskRepo(o, base, 'demo-src');
  fs.rmSync(workspace, { recursive: true, force: true });

  const kinds: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  o.eventSink = (kind, b) => {
    kinds.push(kind);
    bodies.push(b);
  };
  const { err } = await commitPush(null, o, 'boundary');
  if (err) assert.fail(`a refused carrier must not fail the chain publish: ${err.message}`);
  assert.ok(!bareRefSHA(o.remoteURL, taskRefName('demo-src')).ok, 'a carrier whose objects cannot be made local must not land');
  assert.ok(kinds.length === 1 && kinds[0] === EventCarrierPushFailed, `events = ${JSON.stringify(kinds)}, want one ${EventCarrierPushFailed}`);
  const e = bodies[0]!['error'];
  assert.ok(
    typeof e === 'string' && e.includes('borrows objects from another store'),
    `event body = ${JSON.stringify(bodies[0])}, want the original borrowed-store refusal`,
  );
});
