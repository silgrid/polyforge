// Port of internal/polyforge/gitops/wip_test.go (polyforge#286 dev.29 D3b):
// the task-repo WIP lane (polyforge#167) against real git — pushTaskWIP
// snapshots uncommitted work to refs/pf-wip/<name> from a daemon-owned temp
// repo without touching the agent's repo, deletes a stale WIP when the tree
// is clean (or the close is wrapped), and never runs anything the
// agent-controlled repo config names.

import {
  bareRefSHA,
  captureEvents,
  mkBare,
  mkTaskCapsule,
  mkTaskRepoWithWork,
  mustRun,
  setEnv,
  setIdentity,
  taskOpts,
  tempDir,
} from './helpers.ts';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { DirRepos } from '../../src/gitops/layout.ts';
import { CarrierAlerts, pushTaskWIP, type Opts } from '../../src/gitops/index.ts';
import { EventCarrierPushFailed, lock, taskRefName } from '../../src/gitops/gitops.ts';
import { EventTaskWIPSkipped, effectiveInfoFile, taskWIPRefName } from '../../src/gitops/wip.ts';
import { seams } from '../../src/gitops/seams.ts';

type Events = ReturnType<typeof captureEvents>;
type Event = ReturnType<Events>[number];

// wipEnv: a hub bare (no hook) and a capsule with repos/demo-src at one
// work commit. Answers the opts, the repo dir and the work head.
async function wipEnv(t: TestContext, wi: string): Promise<{ o: Opts; repo: string; head: string }> {
  setIdentity(t);
  // never the operator's real global config: an empty throwaway one for
  // the whole test
  const gc = path.join(tempDir(t), 'gitconfig');
  writeT(gc, '');
  setEnv(t, 'GIT_CONFIG_GLOBAL', gc);
  setEnv(t, 'XDG_CONFIG_HOME', tempDir(t));
  const { o, base } = taskOpts(t, wi);
  mkBare(o.remoteURL, false);
  await mkTaskCapsule(o);
  const head = mkTaskRepoWithWork(o.capsuleDir, 'demo-src', path.join(base, 'origin'));
  return { o, repo: path.join(o.capsuleDir, DirRepos, 'demo-src'), head };
}

function writeT(p: string, content: string): void {
  fs.writeFileSync(p, content, { mode: 0o644 });
}

/** strings.Fields */
function fieldsOf(s: string): string[] {
  return s.split(/\s+/).filter((f) => f !== '');
}

// looseObjects counts the repo's loose objects (the WIP lane must write
// none of its blobs, trees or commit into the agent's store).
function looseObjects(gitDir: string): number {
  let n = 0;
  for (const e of fs.readdirSync(path.join(gitDir, 'objects'))) {
    if (e.length !== 2) continue;
    let sub: string[] = [];
    try {
      sub = fs.readdirSync(path.join(gitDir, 'objects', e));
    } catch {
      // Go ignores the error
    }
    n += sub.length;
  }
  return n;
}

// gitArgsProbe: observes every git argv the package builds (Go's test seam
// wrapping the package vars git and gitTimedCtx).
function gitArgsProbe(t: TestContext, probe: (args: string[]) => void): void {
  const g = seams.git;
  const gt = seams.gitTimedCtx;
  seams.git = (env, dir, ...args) => {
    probe(args);
    return g(env, dir, ...args);
  };
  seams.gitTimedCtx = (signal, timeoutMs, env, dir, ...args) => {
    probe(args);
    return gt(signal, timeoutMs, env, dir, ...args);
  };
  t.after(() => {
    seams.git = g;
    seams.gitTimedCtx = gt;
  });
}

// wipTree answers the WIP ref's file list (and fails when there is none).
function wipTree(o: Opts): { wip: string; files: string[] } {
  const r = bareRefSHA(o.remoteURL, taskWIPRefName('demo-src'));
  if (!r.ok) assert.fail('no refs/pf-wip/demo-src');
  return { wip: r.sha, files: fieldsOf(mustRun('git', '--git-dir', o.remoteURL, 'ls-tree', '-r', '--name-only', r.sha)) };
}

function skippedText(evs: Event[]): string {
  let b = '';
  for (const e of evs) {
    if (e.kind === EventTaskWIPSkipped) b += (e.body.skipped as string) + '\n';
  }
  return b;
}

test('TestPushTaskWIPSnapshotsUncommittedWork', { timeout: 60_000 }, async (t) => {
  const { o, repo, head } = await wipEnv(t, 'wi_wip1');
  writeT(path.join(repo, 'work.txt'), 'agent work\nmore\n');
  mustRun('git', '-C', repo, 'add', 'work.txt'); // staged in the agent's index
  writeT(path.join(repo, 'new.txt'), 'untracked\n');
  writeT(path.join(repo, '.gitignore'), '*.tmp\n');
  writeT(path.join(repo, 'scratch.tmp'), 'ignored\n');
  writeT(path.join(repo, '.git', 'info', 'exclude'), 'local-only\n');
  writeT(path.join(repo, 'local-only'), 'excluded\n');
  fs.rmSync(path.join(repo, 'hello.txt'));
  const statusBefore = mustRun('git', '-C', repo, 'status', '--porcelain');
  const indexBefore = fs.readFileSync(path.join(repo, '.git', 'index'));
  const objsBefore = looseObjects(path.join(repo, '.git'));

  await pushTaskWIP(o, true, true);

  const c = bareRefSHA(o.remoteURL, taskRefName('demo-src'));
  if (!c.ok || c.sha !== head) assert.fail(`carrier = ${JSON.stringify(c.sha)} (${c.ok}), want ${JSON.stringify(head)} (mirrored before the WIP)`);
  const w = bareRefSHA(o.remoteURL, taskWIPRefName('demo-src'));
  if (!w.ok) assert.fail('no refs/pf-wip/demo-src for a dirty task repo');
  const wip = w.sha;
  const parents = fieldsOf(mustRun('git', '--git-dir', o.remoteURL, 'rev-list', '--parents', '-n', '1', wip));
  if (parents.length !== 2 || parents[1] !== head) assert.fail(`WIP parents = ${JSON.stringify(parents)}, want exactly HEAD ${head}`);
  const files = fieldsOf(mustRun('git', '--git-dir', o.remoteURL, 'ls-tree', '-r', '--name-only', wip));
  const want = '.gitignore new.txt work.txt';
  assert.equal(files.join(' '), want, `WIP tree = ${JSON.stringify(files)}, want ${want} (untracked in, ignored/excluded/deleted out)`);
  const got = mustRun('git', '--git-dir', o.remoteURL, 'show', wip + ':work.txt');
  assert.equal(got, 'agent work\nmore\n', `WIP work.txt = ${JSON.stringify(got)}`);
  // the agent's repo is untouched: HEAD, index, status, object store
  const h = mustRun('git', '-C', repo, 'rev-parse', 'HEAD').trim();
  assert.equal(h, head, `HEAD moved to ${h}`);
  let indexAfter: Buffer = Buffer.alloc(0);
  try {
    indexAfter = fs.readFileSync(path.join(repo, '.git', 'index'));
  } catch {
    // Go ignores the error
  }
  assert.ok(indexAfter.equals(indexBefore), "the agent's index was rewritten");
  const status = mustRun('git', '-C', repo, 'status', '--porcelain');
  assert.equal(status, statusBefore, `status changed:\n${status}\nwas\n${statusBefore}`);
  const objs = looseObjects(path.join(repo, '.git'));
  assert.equal(objs, objsBefore, `the agent's object store grew ${objsBefore} -> ${objs}`);
});

// No uncommitted changes → no WIP ref; a later clean close (or a wrapped
// close over a dirty tree) deletes a stale one.
test('TestPushTaskWIPCleanTreeAndStaleRef', { timeout: 60_000 }, async (t) => {
  const { o, repo } = await wipEnv(t, 'wi_wip2');
  await pushTaskWIP(o, true, true);
  let w = bareRefSHA(o.remoteURL, taskWIPRefName('demo-src'));
  if (w.ok) assert.fail(`a clean task repo produced a WIP ref ${w.sha}`);
  writeT(path.join(repo, 'new.txt'), 'x\n');
  await pushTaskWIP(o, true, true);
  if (!bareRefSHA(o.remoteURL, taskWIPRefName('demo-src')).ok) assert.fail('setup: no WIP ref for a dirty repo');
  fs.rmSync(path.join(repo, 'new.txt'));
  await pushTaskWIP(o, true, true);
  w = bareRefSHA(o.remoteURL, taskWIPRefName('demo-src'));
  if (w.ok) assert.fail(`a clean close left the stale WIP ref ${w.sha}`);
  writeT(path.join(repo, 'new.txt'), 'y\n');
  await pushTaskWIP(o, true, true);
  await pushTaskWIP(o, false, true); // wrapped
  w = bareRefSHA(o.remoteURL, taskWIPRefName('demo-src'));
  if (w.ok) assert.fail(`a wrapped close left the WIP ref ${w.sha}`);
});

// The WIP is built and pushed from a pf-carrier-* temp repo outside the
// capsule with the carrier-lane flags (argv asserted like the carrier's
// own TestCarrierPushRunsFromATempRepo), and a clean filter / fsmonitor
// planted in the agent's repo config never runs.
test('TestPushTaskWIPRunsFromATempRepo', { timeout: 60_000 }, async (t) => {
  const { o, repo } = await wipEnv(t, 'wi_wip3');
  const marker = path.join(tempDir(t), 'ran');
  mustRun('git', '-C', repo, 'config', 'filter.evil.clean', 'touch ' + marker + '; cat');
  mustRun('git', '-C', repo, 'config', 'core.fsmonitor', 'touch ' + marker + '; true');
  writeT(path.join(repo, '.gitattributes'), '* filter=evil\n');
  writeT(path.join(repo, 'new.txt'), 'x\n');
  let push: string[] = [];
  let add: string[] = [];
  gitArgsProbe(t, (args) => {
    for (const a of args) {
      if (a.endsWith(':' + taskWIPRefName('demo-src'))) push = [...args];
      if (a === 'add') add = [...args];
    }
  });
  await pushTaskWIP(o, true, true);
  const w = bareRefSHA(o.remoteURL, taskWIPRefName('demo-src'));
  if (!w.ok) assert.fail('no WIP ref');
  const wip = w.sha;
  assert.ok(!fs.existsSync(marker), "a program named by the agent's repo config ran during the snapshot");
  if (push.length === 0 || !push[0]!.startsWith('--git-dir=')) assert.fail(`WIP push argv = ${JSON.stringify(push)}, want a --git-dir temp repo`);
  const tmp = push[0]!.slice('--git-dir='.length);
  if (!path.basename(tmp).startsWith('pf-carrier-') || tmp.startsWith(o.capsuleDir)) {
    assert.fail(`temp repo ${JSON.stringify(tmp)} must be a pf-carrier- dir outside the capsule`);
  }
  assert.ok(!fs.existsSync(tmp), `the temp repo ${JSON.stringify(tmp)} must be removed after the push`);
  const wantPush = [
    '-c', 'credential.helper=', '-c', 'http.proxy=',
    '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always',
    'push', '--no-recurse-submodules', o.remoteURL, '+' + wip + ':' + taskWIPRefName('demo-src'),
  ];
  assert.equal(push.slice(1).join(' '), wantPush.join(' '), `WIP push argv = ${JSON.stringify(push)}\nwant --git-dir=<tmp> ${JSON.stringify(wantPush)}`);
  const wantAdd = ['--git-dir=' + tmp, '-c', 'credential.helper=', '-c', 'http.proxy=', '--work-tree=' + repo, 'add', '-A', '--ignore-errors'];
  assert.equal(add.join(' '), wantAdd.join(' '), `WIP add argv = ${JSON.stringify(add)}\nwant ${JSON.stringify(wantAdd)}`);
});

// S1: an embedded repository — even one without a commit, which makes a
// plain `add -A` fail outright — is left out and reported; the rest of
// the uncommitted work is still saved.
test('TestPushTaskWIPSkipsEmbeddedRepos', { timeout: 60_000 }, async (t) => {
  const { o, repo } = await wipEnv(t, 'wi_wip4');
  const events = captureEvents(o);
  writeT(path.join(repo, 'new.txt'), 'keep me\n');
  mustRun('git', 'init', '-q', path.join(repo, 'vendor', 'empty'));
  writeT(path.join(repo, 'vendor', 'empty', 'f.txt'), 'x\n');
  mustRun('git', 'init', '-q', path.join(repo, 'with space'));
  writeT(path.join(repo, 'with space', 'g.txt'), 'y\n');
  mustRun('git', '-C', path.join(repo, 'with space'), 'add', '-A');
  mustRun('git', '-C', path.join(repo, 'with space'), 'commit', '-q', '-m', 'nested');
  await pushTaskWIP(o, true, true);
  const { files } = wipTree(o);
  assert.equal(files.join(' '), 'hello.txt new.txt work.txt', `WIP tree = ${JSON.stringify(files)}, want the embedded repos left out`);
  const sk = skippedText(events());
  if (!sk.includes('vendor/empty (embedded git repository)') || !sk.includes('with space (embedded git repository)')) {
    assert.fail(`task_wip_skipped = ${JSON.stringify(sk)}, want both embedded repos named`);
  }
});

// S2: a blob over the carrier limit is left out (a tracked one keeps its
// HEAD content — never turned into a deletion); above the total cap the
// largest changed files go first.
test('TestPushTaskWIPBoundsBlobsAndTotal', { timeout: 60_000 }, async (t) => {
  const { o, repo } = await wipEnv(t, 'wi_wip5');
  const events = captureEvents(o);
  const oldBlob = seams.wipBlobCap;
  const oldTotal = seams.wipTotalCap;
  t.after(() => {
    seams.wipBlobCap = oldBlob;
    seams.wipTotalCap = oldTotal;
  });
  seams.wipBlobCap = 100;
  seams.wipTotalCap = 50;
  writeT(path.join(repo, 'hello.txt'), 'h'.repeat(200)); // tracked, over the blob cap
  writeT(path.join(repo, 'huge.bin'), 'u'.repeat(150)); // untracked, over the blob cap
  writeT(path.join(repo, 'a.txt'), 'a'.repeat(30));
  writeT(path.join(repo, 'b.txt'), 'b'.repeat(20));
  writeT(path.join(repo, 'c.txt'), 'c'.repeat(10));
  await pushTaskWIP(o, true, true);
  const { wip, files } = wipTree(o);
  assert.equal(files.join(' '), 'b.txt c.txt hello.txt work.txt', `WIP tree = ${JSON.stringify(files)}, want huge.bin and the largest (a.txt) left out, hello.txt kept`);
  const got = mustRun('git', '--git-dir', o.remoteURL, 'show', wip + ':hello.txt');
  assert.equal(got, 'hello\n', `an over-limit tracked file must keep its HEAD content in the WIP, got ${JSON.stringify(got)}`);
  const sk = skippedText(events());
  for (const p of ['hello.txt (', 'huge.bin (', 'a.txt (']) {
    if (!sk.includes(p)) assert.fail(`task_wip_skipped = ${JSON.stringify(sk)}, want ${p}`);
  }
  const msg = mustRun('git', '--git-dir', o.remoteURL, 'log', '-1', '--format=%B', wip);
  assert.ok(msg.includes('huge.bin'), `the WIP commit message does not record the left-out paths: ${JSON.stringify(msg)}`);
});

// N1: files whose attributes name the lfs or git-crypt filter are left
// out (the snapshot applies no filter: raw content is the smudged form).
test('TestPushTaskWIPSkipsFilteredFiles', { timeout: 60_000 }, async (t) => {
  const { o, repo } = await wipEnv(t, 'wi_wip6');
  const events = captureEvents(o);
  writeT(path.join(repo, '.gitattributes'), '*.psd filter=lfs diff=lfs merge=lfs -text\nsecret/** filter=git-crypt diff=git-crypt\n');
  writeT(path.join(repo, 'art.psd'), 'big binary\n');
  fs.mkdirSync(path.join(repo, 'secret'), { recursive: true, mode: 0o755 });
  writeT(path.join(repo, 'secret', 'key'), 'plaintext\n');
  await pushTaskWIP(o, true, true);
  const { files } = wipTree(o);
  assert.equal(files.join(' '), '.gitattributes hello.txt work.txt', `WIP tree = ${JSON.stringify(files)}, want the lfs/git-crypt files left out`);
  const sk = skippedText(events());
  if (!sk.includes('art.psd (filter=lfs') || !sk.includes('secret/key (filter=git-crypt')) {
    assert.fail(`task_wip_skipped = ${JSON.stringify(sk)}`);
  }
});

// S4: the ignore rules the carrier env would drop still apply — the
// operator's global ignore file (XDG default and core.excludesFile) and
// the repo's own core.excludesFile.
test('TestPushTaskWIPHonoursGlobalAndRepoExcludes', { timeout: 60_000 }, async (t) => {
  const { o, repo } = await wipEnv(t, 'wi_wip7');
  const xdg = tempDir(t);
  setEnv(t, 'XDG_CONFIG_HOME', xdg);
  fs.mkdirSync(path.join(xdg, 'git'), { recursive: true, mode: 0o755 });
  writeT(path.join(xdg, 'git', 'ignore'), '*.secret\n');
  writeT(path.join(repo, 'x.secret'), 'global-ignored\n');
  writeT(path.join(repo, 'new.txt'), 'keep\n');
  await pushTaskWIP(o, true, true);
  let files = wipTree(o).files;
  assert.equal(files.join(' '), 'hello.txt new.txt work.txt', `WIP tree = ${JSON.stringify(files)}, want the XDG-ignored file left out`);
  // the operator's global core.excludesFile (a throwaway global config:
  // never the real one)
  const gc = path.join(tempDir(t), 'gitconfig');
  setEnv(t, 'GIT_CONFIG_GLOBAL', gc);
  const global = path.join(tempDir(t), 'global-ignore');
  writeT(global, '*.op\n');
  mustRun('git', 'config', '--file', gc, 'core.excludesFile', global);
  writeT(path.join(repo, 'y.op'), 'op-ignored\n');
  await pushTaskWIP(o, true, true);
  files = wipTree(o).files;
  assert.equal(files.join(' '), 'hello.txt new.txt work.txt', `WIP tree = ${JSON.stringify(files)}, want the globally ignored file left out`);
  // the repo's own core.excludesFile wins over the global one
  const repoIgnore = path.join(tempDir(t), 'repo-ignore');
  writeT(repoIgnore, '*.local\n*.op\n');
  mustRun('git', '-C', repo, 'config', 'core.excludesFile', repoIgnore);
  writeT(path.join(repo, 'z.local'), 'repo-ignored\n');
  await pushTaskWIP(o, true, true);
  files = wipTree(o).files;
  assert.equal(files.join(' '), 'hello.txt new.txt work.txt', `WIP tree = ${JSON.stringify(files)}, want the repo-excludesFile ignored file left out`);
});

// S-C: when the keep snapshot cannot be pushed, the hub's older WIP ref
// is left alone (it is only applied on its own parent — the state it was
// taken on — so it beats nothing) and carrier_push_failed names the WIP
// ref and says the hub's WIP predates this close.
test('TestPushTaskWIPFailureKeepsOlderRef', { timeout: 60_000 }, async (t) => {
  const { o, repo } = await wipEnv(t, 'wi_wip8');
  const events = captureEvents(o);
  writeT(path.join(repo, 'new.txt'), 'v1\n');
  await pushTaskWIP(o, true, true);
  const f = bareRefSHA(o.remoteURL, taskWIPRefName('demo-src'));
  if (!f.ok) assert.fail('setup: no first WIP');
  const first = f.sha;
  // the hub now refuses WIP updates (deletion still allowed)
  const hook =
    '#!/bin/sh\nzero=0000000000000000000000000000000000000000\nwhile read old new ref; do\n  case "$ref" in refs/pf-wip/*) [ "$new" = "$zero" ] || { echo refused >&2; exit 1; } ;; esac\ndone\nexit 0\n';
  fs.writeFileSync(path.join(o.remoteURL, 'hooks', 'pre-receive'), hook, { mode: 0o755 });
  writeT(path.join(repo, 'new.txt'), 'v2\n');
  await pushTaskWIP(o, true, true);
  const w = bareRefSHA(o.remoteURL, taskWIPRefName('demo-src'));
  if (!w.ok || w.sha !== first) assert.fail(`a failed WIP push must leave the older snapshot ${first} alone, got ${JSON.stringify(w.sha)} (${w.ok})`);
  let failed = false;
  for (const e of events()) {
    if (e.kind === EventCarrierPushFailed && e.body.ref === taskWIPRefName('demo-src') && (e.body.error as string).includes('predates this close')) {
      failed = true;
    }
  }
  assert.ok(failed, `no carrier_push_failed for the WIP ref: ${JSON.stringify(events())}`);
});

// A task repo with a merge in progress (the sync step's resolver at work,
// an agent's own merge) takes no WIP snapshot: a re-claim would restore the
// merge as plain edits with no MERGE_HEAD. HEAD is unmoved, so the hub's
// older WIP ref stands and the carrier still mirrors HEAD; once the merge
// is committed the next close snapshots again.
test('TestPushTaskWIPSkipsAMergeInProgress', { timeout: 60_000 }, async (t) => {
  const { o, repo, head } = await wipEnv(t, 'wi_wip_merge');
  const events = captureEvents(o);
  writeT(path.join(repo, 'new.txt'), 'v1\n');
  await pushTaskWIP(o, true, true);
  const f = bareRefSHA(o.remoteURL, taskWIPRefName('demo-src'));
  if (!f.ok) assert.fail('setup: no first WIP');
  const first = f.sha;
  mustRun('git', '-C', repo, 'checkout', '-q', '-b', 'side');
  writeT(path.join(repo, 'side.txt'), 'side\n');
  mustRun('git', '-C', repo, 'add', 'side.txt');
  mustRun('git', '-C', repo, 'commit', '-q', '-m', 'side');
  mustRun('git', '-C', repo, 'checkout', '-q', '-');
  mustRun('git', '-C', repo, 'merge', '-q', '--no-commit', '--no-ff', 'side');
  assert.ok(fs.existsSync(path.join(repo, '.git', 'MERGE_HEAD')), 'setup: no merge in progress');
  await pushTaskWIP(o, true, true);
  const w = bareRefSHA(o.remoteURL, taskWIPRefName('demo-src'));
  if (!w.ok || w.sha !== first) assert.fail(`a merge in progress must leave the older snapshot ${first} alone, got ${JSON.stringify(w.sha)} (${w.ok})`);
  const c = bareRefSHA(o.remoteURL, taskRefName('demo-src'));
  if (!c.ok || c.sha !== head) assert.fail(`carrier = ${JSON.stringify(c.sha)} (${c.ok}), want HEAD ${head}`);
  const text = skippedText(events());
  assert.ok(text.includes('a merge is in progress (MERGE_HEAD)'), `task_wip_skipped names the merge in progress: ${JSON.stringify(text)}`);
  assert.ok(fs.existsSync(path.join(repo, '.git', 'MERGE_HEAD')), 'the merge in progress is left as it was');
  mustRun('git', '-C', repo, 'commit', '-q', '--no-edit');
  const merged = mustRun('git', '-C', repo, 'rev-parse', 'HEAD').trim();
  await pushTaskWIP(o, true, true);
  const w2 = bareRefSHA(o.remoteURL, taskWIPRefName('demo-src'));
  const parents = w2.ok ? fieldsOf(mustRun('git', '--git-dir', o.remoteURL, 'rev-list', '--parents', '-n', '1', w2.sha)) : [];
  if (!w2.ok || parents.length !== 2 || parents[1] !== merged) {
    assert.fail(`after the merge commit the next close snapshots on it: ${JSON.stringify(w2.sha)} ${JSON.stringify(parents)} (merge ${merged})`);
  }
});

// N2: an expired Deadline cuts every lane call: nothing is pushed.
test('TestPushTaskWIPHonoursDeadline', { timeout: 60_000 }, async (t) => {
  const { o, repo } = await wipEnv(t, 'wi_wip9');
  const events = captureEvents(o);
  writeT(path.join(repo, 'new.txt'), 'x\n');
  // context.WithDeadline(now - 1s): already ended, for its deadline
  o.signal = AbortSignal.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
  const start = Date.now();
  await pushTaskWIP(o, true, true);
  assert.ok(!bareRefSHA(o.remoteURL, taskWIPRefName('demo-src')).ok, 'a WIP was pushed past the deadline');
  const el = Date.now() - start;
  assert.ok(el <= 30_000, `the lane ran ${el}ms past an expired deadline`);
  // the alerts say why: the deadline, not a misleading layout refusal
  let n = 0;
  for (const e of events()) {
    if (e.kind !== EventCarrierPushFailed) continue;
    n++;
    if (!(e.body.error as string).includes('deadline exceeded')) {
      assert.fail(`carrier_push_failed after the deadline = ${JSON.stringify(e)}, want it to name the deadline`);
    }
  }
  assert.ok(n > 0, 'no carrier_push_failed for the lost snapshot');
});

// S-A: a file git cannot read (root-owned build output, mode 000) is left
// out and reported; the rest of the work is still saved. Root reads any
// file regardless of mode, so the test needs a non-root euid.
test('TestPushTaskWIPSkipsUnreadableFiles', { timeout: 60_000 }, async (t) => {
  if (process.geteuid?.() === 0) {
    t.skip('root reads mode-000 files: run as a non-root user');
    return;
  }
  const { o, repo } = await wipEnv(t, 'wi_wip10');
  const events = captureEvents(o);
  writeT(path.join(repo, 'new.txt'), 'keep\n');
  writeT(path.join(repo, 'locked.out'), 'docker output\n');
  fs.chmodSync(path.join(repo, 'locked.out'), 0);
  t.after(() => {
    try {
      fs.chmodSync(path.join(repo, 'locked.out'), 0o644);
    } catch {
      // gone with its temp dir
    }
  });
  await pushTaskWIP(o, true, true);
  const { files } = wipTree(o);
  assert.equal(files.join(' '), 'hello.txt new.txt work.txt', `WIP tree = ${JSON.stringify(files)}, want the unreadable file left out and the rest saved`);
  const sk = skippedText(events());
  assert.ok(sk.includes('locked.out (unreadable'), `task_wip_skipped = ${JSON.stringify(sk)}, want locked.out named`);
});

// N: the repo's .git/info/attributes counts for the lfs/git-crypt rule,
// and an embedded repository inside an ignored directory is neither
// walked nor reported.
test('TestPushTaskWIPInfoAttributesAndIgnoredEmbedded', { timeout: 60_000 }, async (t) => {
  const { o, repo } = await wipEnv(t, 'wi_wip11');
  const events = captureEvents(o);
  writeT(path.join(repo, '.git', 'info', 'attributes'), '*.psd filter=lfs\n');
  writeT(path.join(repo, 'art.psd'), 'smudged\n');
  writeT(path.join(repo, '.gitignore'), 'build/\n');
  mustRun('git', 'init', '-q', path.join(repo, 'build', 'dep'));
  writeT(path.join(repo, 'new.txt'), 'keep\n');
  await pushTaskWIP(o, true, true);
  const { files } = wipTree(o);
  assert.equal(files.join(' '), '.gitignore hello.txt new.txt work.txt', `WIP tree = ${JSON.stringify(files)}`);
  const sk = skippedText(events());
  assert.ok(sk.includes('art.psd (filter=lfs'), `task_wip_skipped = ${JSON.stringify(sk)}, want art.psd (info/attributes lfs)`);
  assert.ok(!sk.includes('build'), `an embedded repo under an ignored dir was reported: ${JSON.stringify(sk)}`);
});

// A cancelled WIP lane (the driver or job context ending mid-push) kills
// its hung git call's process group and releases the per-WI lock at once,
// so the work item's next close does not wait out the lane's deadline; it
// raises no carrier_push_failed and keeps the once-per-ref alert.
test('TestPushTaskWIPStopsPromptlyOnCancel', { timeout: 120_000 }, async (t) => {
  const { o, repo } = await wipEnv(t, 'wi_wip_cancel');
  const events = captureEvents(o);
  const alerts = new CarrierAlerts();
  o.carrierAlerts = alerts;
  writeT(path.join(repo, 'new.txt'), 'x\n');
  const marker = path.join(tempDir(t), 'push-entered');
  fs.mkdirSync(path.join(o.remoteURL, 'hooks'), { recursive: true, mode: 0o755 });
  fs.writeFileSync(path.join(o.remoteURL, 'hooks', 'pre-receive'), "#!/bin/sh\ntouch '" + marker + "'\nsleep 120\n", { mode: 0o755 });
  // context.WithTimeout(5m) + cancel()
  const ac = new AbortController();
  o.signal = AbortSignal.any([ac.signal, AbortSignal.timeout(5 * 60_000)]);
  t.after(() => ac.abort());
  let finished = false;
  const done = pushTaskWIP(o, true, true).then(() => {
    finished = true;
  });
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (fs.existsSync(marker)) break;
    if (Date.now() > deadline) {
      ac.abort();
      await done;
      assert.fail("the lane's push never reached the hub");
    }
    await sleep(10);
  }
  ac.abort();
  const start = Date.now();
  await Promise.race([done, sleep(10_000)]);
  assert.ok(finished, 'the cancelled lane did not return');
  let release: (() => void) | null = null;
  await Promise.race([
    lock(o.workItemID).then((r) => {
      release = r;
    }),
    sleep(5_000),
  ]);
  if (release === null) assert.fail('the per-WI lock is still held after the cancelled lane returned');
  (release as () => void)();
  const el = Date.now() - start;
  assert.ok(el <= 2_000, `the cancelled lane released the lock after ${el}ms, want about at once`);
  // a cancellation is not a failure: no carrier_push_failed, and the
  // once-per-ref alert stays for a real failure
  for (const e of events()) {
    if (e.kind === EventCarrierPushFailed) assert.fail(`a cancelled lane raised ${JSON.stringify(e)}`);
  }
  for (const ref of [taskRefName('demo-src'), taskWIPRefName('demo-src')]) {
    assert.ok(alerts.first(ref), `the cancelled lane consumed the alert for ${ref}`);
  }
});

// B4: the task repo's config is read without includes — an include.path
// naming another file that sets core.excludesFile is not followed, while
// a key set in the repo config itself still wins. A pin, not a repro:
// `git config --file` already defaults to --no-includes, so this holds
// on the code the audit read too.
test('TestEffectiveInfoFileIgnoresRepoIncludes', { timeout: 60_000 }, async (t) => {
  const { o, repo } = await wipEnv(t, 'wi_wip_inc');
  const xdg = tempDir(t);
  setEnv(t, 'XDG_CONFIG_HOME', xdg);
  const gc = path.join(tempDir(t), 'gitconfig');
  writeT(gc, '');
  setEnv(t, 'GIT_CONFIG_GLOBAL', gc);
  const included = path.join(tempDir(t), 'included.cfg');
  writeT(included, '[core]\n\texcludesFile = /from/the/included/file\n');
  mustRun('git', '-C', repo, 'config', 'include.path', included);
  let got = await effectiveInfoFile(o, repo, tempDir(t), 'core.excludesFile', 'ignore');
  assert.equal(got, path.join(xdg, 'git', 'ignore'), `effective excludes file = ${JSON.stringify(got)}, want the XDG default (the include must not be followed)`);
  mustRun('git', '-C', repo, 'config', 'core.excludesFile', '/set/directly');
  got = await effectiveInfoFile(o, repo, tempDir(t), 'core.excludesFile', 'ignore');
  assert.equal(got, '/set/directly', `effective excludes file = ${JSON.stringify(got)}, want the repo config's own value`);
});
