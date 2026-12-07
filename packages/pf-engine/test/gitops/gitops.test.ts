// Ported from internal/polyforge/gitops/gitops_test.go (polyforge#286 dev.29
// D3b, group A): REAL-git regressions for the capsule chain choke point —
// init→commit→push against a local bare repo, the clean-tree path, the
// (absent) push option, credential delivery over http via the one-shot
// askpass helper (never argv), and stale-lock aging.
//
// TestPushAndCloneOverHTTPWithCredential serves git http-backend on
// 127.0.0.1: run this file inside a network namespace
// (`unshare -n sh -c 'ip link set lo up && exec …'`).

import {
  bareRefSHA,
  isPointerFile,
  mkBare,
  mkCapsule,
  mustRun,
  run,
  setEnv,
  setIdentity,
  tempDir,
  testOpts,
  writeDirty,
} from './helpers.ts';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import { spawn } from 'node:child_process';
import { PfError } from '@polyforge/pf-core/errors';
import { ERROR_CODES } from '@polyforge/pf-core/contract';
import {
  ErrEmptyHistory,
  clone,
  commitPush,
  isLocalGitlink,
  isPermanentPushRejection,
  lock,
  optsEnv,
  sweepAskpass,
  type Opts,
} from '../../src/gitops/index.ts';
import { credentialEnv, hubEnv, lockEntries, staleLockAgeMs } from '../../src/gitops/gitops.ts';
import { seams } from '../../src/gitops/seams.ts';

/** errorsIs is Go's errors.Is along the cause chain. */
function errorsIs(err: unknown, target: Error): boolean {
  for (let e: unknown = err; e instanceof Error; e = e.cause) {
    if (e === target) return true;
  }
  return false;
}

/** dirExists is the Go package's dirExists. */
function dirExists(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** alive is syscall.Kill(pid, 0) == nil. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** lockWithin acquires the per-WI lock, or answers null when it is still held after ms. */
async function lockWithin(id: string, ms: number): Promise<(() => void) | null> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((r) => {
    timer = setTimeout(() => r(null), ms);
  });
  try {
    return await Promise.race([lock(id), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** hangingHook installs a pre-receive hook that records its pid and never returns; answers the marker path. */
function hangingHook(t: TestContext, barePath: string): string {
  const marker = path.join(tempDir(t), 'hook-alive');
  const hook = '#!/bin/sh\necho $$ > ' + marker + '\nexec sleep 300\n';
  fs.writeFileSync(path.join(barePath, 'hooks', 'pre-receive'), hook, { mode: 0o755 });
  // the test's own sleeper never outlives the test, whatever it asserted
  t.after(() => {
    try {
      const pid = Number.parseInt(fs.readFileSync(marker, 'utf8').trim(), 10);
      if (pid > 0 && alive(pid)) process.kill(pid, 'SIGKILL');
    } catch {
      // the hook never ran
    }
  });
  return marker;
}

/** sleeperGone waits up to 5s for the hook's sleeper to die; kills it and fails otherwise. */
async function sleeperGone(marker: string, what: string): Promise<void> {
  let raw: string;
  try {
    raw = fs.readFileSync(marker, 'utf8');
  } catch (err) {
    assert.fail(`the hook never ran: ${String(err)}`);
  }
  const pid = Number.parseInt(raw.trim(), 10) || 0;
  const deadline = Date.now() + 5000;
  while (pid > 0 && alive(pid)) {
    if (Date.now() > deadline) {
      process.kill(pid, 'SIGKILL');
      assert.fail(`the hook's sleeper ${pid} survived ${what}`);
    }
    await sleep(50);
  }
}

// ---------------------------------------------------------------------------
// commit + push

test('TestCommitPushEveryRoundLands', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, bare: barePath } = testOpts(t, 'wi_seq');
  const bare = mkBare(barePath, true);
  await mkCapsule(o);

  for (let i = 1; i <= 3; i++) {
    writeDirty(o, `f${i}.txt`, `round ${i}\n`);
    const r = await commitPush(null, o, `observe: execution v${i}`);
    assert.ok(r.err === null && r.pushed, `round ${i}: CommitPush = (${r.sha}, ${r.pushed}, ${r.err})`);
    assert.notEqual(r.sha, '', `round ${i}: local SHA missing`);
    assert.equal(bare.commits(), i, `round ${i}: bare main commits`);
  }
  assert.equal(bare.pushesSeen().length, 3, 'pushes seen by hook');
});

// A step's own `git commit` in the capsule root lands on the chain as an
// ordinary commit: the next publish pushes it as it is, on top of the
// daemon's history, and the daemon's next commit builds on it.
test('TestCommitPushPublishesAForeignCommitAsIs', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, bare: barePath } = testOpts(t, 'wi_foreign');
  const bare = mkBare(barePath, true);
  await mkCapsule(o);
  writeDirty(o, 'a.txt', 'a\n');
  let r = await commitPush(null, o, 'observe: v1');
  assert.ok(r.err === null && r.pushed, `CommitPush: pushed=${r.pushed} err=${r.err}`);
  writeDirty(o, 'agent.txt', 'agent\n');
  mustRun('git', '-C', o.capsuleDir, 'add', 'agent.txt');
  mustRun('git', '-C', o.capsuleDir, 'commit', '-q', '-m', "agent's own commit");
  const foreign = mustRun('git', '-C', o.capsuleDir, 'rev-parse', 'HEAD');
  writeDirty(o, 'b.txt', 'b\n');
  r = await commitPush(null, o, 'observe: v2');
  assert.ok(r.err === null && r.pushed, `CommitPush over a foreign commit: pushed=${r.pushed} err=${r.err}`);
  const anc = run('git', '--git-dir', barePath, 'merge-base', '--is-ancestor', foreign.trim(), 'main');
  assert.ok(anc.ok, `the foreign commit is not on the hub's chain as it was: ${anc.out}`);
  const got = bareRefSHA(barePath, 'refs/heads/main');
  assert.ok(got.ok && got.sha === r.sha, `hub main = ${got.sha}, want the daemon's commit ${r.sha}`);
  assert.equal(bare.commits(), 3, 'hub main commits');
});

// A publish whose context ended while it waited for the per-WI lock
// commits nothing (a local commit it would never push).
test('TestCommitPushEndedContextCommitsNothing', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, bare: barePath } = testOpts(t, 'wi_ended');
  const bare = mkBare(barePath, true);
  await mkCapsule(o);
  writeDirty(o, 'a.txt', 'a\n');
  const ac = new AbortController();
  ac.abort();
  const r = await commitPush(ac.signal, o, 'observe: v1');
  assert.ok(r.err !== null && !r.pushed, `an ended context must refuse the publish: pushed=${r.pushed} err=${r.err}`);
  assert.ok(!run('git', '--git-dir', o.gitDir, 'rev-parse', '--verify', '-q', 'HEAD').ok, 'a commit was created under an ended context');
  assert.ok(!bare.hasMain(), 'something was pushed under an ended context');
});

// A step's own commit in the capsule root that records a gitlink is
// refused locally with the typed GIT-412 before the push (the hook would
// refuse it on every push), and nothing reaches the hub.
test('TestCommitPushRefusesAnUnpushedGitlinkCommit', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, bare: barePath } = testOpts(t, 'wi_agentlink');
  const bare = mkBare(barePath, true);
  await mkCapsule(o);
  writeDirty(o, 'a.txt', 'a\n');
  let r = await commitPush(null, o, 'observe: v1');
  assert.ok(r.err === null && r.pushed, `CommitPush: pushed=${r.pushed} err=${r.err}`);
  mustRun('git', '-C', o.capsuleDir, 'update-index', '--add', '--cacheinfo', '160000,0123456789012345678901234567890123456789,vendored');
  mustRun('git', '-C', o.capsuleDir, 'commit', '-q', '-m', 'agent commit with a gitlink');
  r = await commitPush(null, o, 'observe: v2');
  assert.ok(!r.pushed && isLocalGitlink(r.err), `want the typed local gitlink refusal, got pushed=${r.pushed} err=${r.err}`);
  const msg = r.err!.message;
  assert.ok(msg.includes('vendored') && msg.includes('git reset --soft'), `the refusal must name the path and the undo: ${msg}`);
  assert.equal(bare.commits(), 1, 'hub main must hold only the first commit');
});

test('TestCommitPushRetryCarriesTheStandingCommit', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, bare: barePath } = testOpts(t, 'wi_retry');
  const bare = mkBare(barePath, true);
  await mkCapsule(o);

  // Round 1: the remote is dead — the commit lands locally, push fails.
  const dead: Opts = { ...o, remoteURL: path.join(tempDir(t), 'nowhere.git') };
  writeDirty(o, 'a.txt', 'a\n');
  const r1 = await commitPush(null, dead, 'first');
  assert.ok(r1.err !== null && !r1.pushed, `push to a dead remote must fail: (${r1.sha}, ${r1.pushed}, ${r1.err})`);
  assert.notEqual(r1.sha, '', 'the local commit must still be reported on push failure');
  // Round 2: a new change against the live remote — the push carries
  // BOTH commits.
  writeDirty(o, 'b.txt', 'b\n');
  const r2 = await commitPush(null, o, 'second');
  assert.ok(r2.err === null && r2.pushed, `CommitPush = (${r2.sha}, ${r2.pushed}, ${r2.err})`);
  assert.notEqual(r2.sha, r1.sha, 'the second commit must be a new SHA');
  assert.equal(bare.commits(), 2, 'bare main must hold both commits');
});

test('TestCommitPushCleanTreePushesStandingHead', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, bare: barePath } = testOpts(t, 'wi_clean');
  const bare = mkBare(barePath, true);
  await mkCapsule(o);

  writeDirty(o, 'a.txt', 'a\n');
  const r = await commitPush(null, o, 'one');
  assert.ok(r.err === null && r.pushed, `CommitPush = (${r.sha}, ${r.pushed}, ${r.err})`);
  const pushes = bare.pushesSeen().length;

  // Clean tree: no error, the standing HEAD — and an HONEST push
  // result. The re-push of an already-pushed HEAD is an idempotent
  // no-op ("Everything up-to-date": the hook saw nothing more), but
  // pushed reports the truthful server-reached state, not a
  // presumed one.
  const r2 = await commitPush(null, o, 'wrap: wrapped');
  assert.equal(r2.err, null, `clean tree must not error: ${r2.err}`);
  assert.ok(r2.pushed, "clean tree must report the standing HEAD's push honestly (pushed=true)");
  // Clean tree performs no commit call: commit_ms is the honest zero,
  // while the push round-trip is timed just the same.
  assert.equal(r2.timings.commitMs, 0, 'clean tree must carry commit_ms=0 (no commit call)');
  assert.ok(r2.timings.pushMs >= 0, `push_ms must be non-negative, got ${r2.timings.pushMs}`);
  assert.equal(r2.sha, r.sha, 'clean tree must answer the standing HEAD');
  assert.equal(bare.pushesSeen().length, pushes, 'clean tree re-push must be an idempotent no-op');
});

// TestCommitPushCleanTreeRetryIsHonestAfterFailedPush is the N1
// regression: a commit lands locally, the push fails, and the retry hits
// a CLEAN tree. The retry must attempt the push of the standing HEAD
// (so a still-dead server answers with its error, not a fake success)
// and once the server is back it must report pushed=true with the
// standing SHA — never let a clean tree fake a publish.
test('TestCommitPushCleanTreeRetryIsHonestAfterFailedPush', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, bare: barePath } = testOpts(t, 'wi_cleantree');
  const bare = mkBare(barePath, true);
  await mkCapsule(o);

  // Round 1: the remote is dead — the commit lands locally, push fails.
  const dead: Opts = { ...o, remoteURL: path.join(tempDir(t), 'nowhere.git') };
  writeDirty(o, 'a.txt', 'a\n');
  const r1 = await commitPush(null, dead, 'first');
  assert.ok(r1.err !== null && !r1.pushed, `push to a dead remote must fail: (${r1.sha}, ${r1.pushed}, ${r1.err})`);
  assert.notEqual(r1.sha, '', 'the local commit must still be reported on push failure');

  // Round 2: the tree is clean, the remote STILL dead — the retry
  // must NOT fake success. It pushes the standing HEAD, fails, and
  // reports the error.
  const r2 = await commitPush(null, dead, 'retry on clean tree');
  assert.notEqual(r2.err, null, 'a clean-tree retry against a dead remote must surface the push error');
  assert.ok(!r2.pushed, 'a failed clean-tree retry must not report pushed=true');
  assert.equal(r2.sha, r1.sha, 'clean tree must answer the standing HEAD');
  assert.ok(!bare.hasMain(), 'nothing may have reached the server through the dead remote');

  // Round 3: the tree is still clean, the server is back — the retry
  // pushes the standing HEAD through and reports pushed=true.
  const r3 = await commitPush(null, o, 'retry once the server is back');
  assert.ok(r3.err === null && r3.pushed, `clean-tree retry against the live remote = (${r3.sha}, ${r3.pushed}, ${r3.err})`);
  assert.equal(r3.sha, r1.sha, 'the standing HEAD must be the one pushed');
  assert.equal(bare.commits(), 1, 'bare main commits');
});

// TestCommitPushCleanTreeWithNoHistoryIsTyped covers the practically
// unreachable shape (materialization always leaves untracked files): a
// clean porcelain with no standing HEAD must answer the typed
// ErrEmptyHistory, not raw rev-parse noise.
test('TestCommitPushCleanTreeWithNoHistoryIsTyped', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, bare: barePath } = testOpts(t, 'wi_nohist');
  mkBare(barePath, false);
  await mkCapsule(o); // initialized, unborn branch, empty tree: clean porcelain

  const r = await commitPush(null, o, 'nothing anywhere');
  assert.notEqual(r.err, null, `clean tree with no history must error: (${r.sha}, ${r.pushed})`);
  assert.ok(errorsIs(r.err, ErrEmptyHistory), `the error must be the typed ErrEmptyHistory, got ${r.err}`);
});

test('TestCommitPushFirstCommitOnUnbornBranch', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, bare: barePath } = testOpts(t, 'wi_unborn');
  const bare = mkBare(barePath, true);
  await mkCapsule(o);

  writeDirty(o, 'first.txt', 'first\n');
  const r = await commitPush(null, o, 'first');
  assert.ok(r.err === null && r.pushed, `first CommitPush = (${r.pushed}, ${r.err})`);
  assert.equal(bare.commits(), 1, 'bare main commits');
});

// A push carries no push option: session fencing is the hub proxy's
// credential check.
test('TestPushCarriesNoPushOption', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, bare: barePath } = testOpts(t, 'wi_popt');
  const bare = mkBare(barePath, true);
  await mkCapsule(o);

  writeDirty(o, 'a.txt', 'a\n');
  const r = await commitPush(null, o, 'one');
  assert.ok(r.err === null && r.pushed, `CommitPush = (${r.pushed}, ${r.err})`);
  const seen = bare.pushesSeen();
  assert.equal(seen.length, 1, 'hook invocations');
  assert.equal(seen[0], '0|', 'push options seen: want none');
});

// ---------------------------------------------------------------------------
// credential delivery: askpass helper, http:// transport, argv hygiene

test('TestAskpassScriptShapeAndCleanup', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o } = testOpts(t, 'wi_askpass');
  o.remoteURL = 'http://127.0.0.1:1/wi_askpass.git';

  const { additions, cleanup } = await credentialEnv(o);
  t.after(() => cleanup());
  let script = '';
  let prompt = '';
  for (const kv of additions) {
    if (kv.startsWith('GIT_ASKPASS=')) script = kv.slice('GIT_ASKPASS='.length);
    if (kv === 'GIT_TERMINAL_PROMPT=0') prompt = kv;
  }
  assert.ok(script !== '' && prompt !== '', `env additions wrong: ${JSON.stringify(additions)}`);
  // the helper lives OUTSIDE the capsule, in a 0700 dir under the git
  // root the startup sweep covers
  assert.ok(!script.startsWith(o.capsuleDir), 'the askpass helper must not live inside the capsule');
  assert.equal(path.dirname(script), path.join(path.dirname(o.gitDir), 'askpass'), `askpass helper ${script} is not under the git root's askpass/`);
  assert.equal(fs.statSync(path.dirname(script)).mode & 0o777, 0o700, 'askpass dir must be 0700');
  assert.equal(fs.statSync(script).mode & 0o777, 0o700, 'askpass script must be 0700');
  // the helper answers username and password prompts
  for (const tc of [
    { ask: "Username for 'http://x': ", want: o.username },
    { ask: "Password for 'http://x': ", want: o.secret },
  ]) {
    const r = run(script, tc.ask);
    assert.ok(r.ok, `askpass ${JSON.stringify(tc.ask)}: ${r.out}`);
    assert.equal(r.out.trim(), tc.want, `askpass ${JSON.stringify(tc.ask)}`);
  }
  await cleanup();
  assert.ok(!fs.existsSync(script), 'cleanup must remove the script');
});

// TestAskpassConcurrentWorkItemsKeepEachOthersHelpers: two work items share
// <gitRoot>/askpass. One's cleanup must never take the directory (or the
// other's helper) away while the other is writing or using its own: every
// delivery started beside a cleanup succeeds, and its helper still answers
// after the other's cleanup.
test('TestAskpassConcurrentWorkItemsKeepEachOthersHelpers', { timeout: 60_000 }, async (t) => {
  const { o: a } = testOpts(t, 'wi_ask_a');
  const b: typeof a = { ...a, workItemID: 'wi_ask_b', gitDir: path.join(path.dirname(a.gitDir), 'wi_ask_b.git'), username: 'wi_ask_b' };
  a.remoteURL = 'http://127.0.0.1:1/wi_ask_a.git';
  b.remoteURL = 'http://127.0.0.1:1/wi_ask_b.git';
  const failures: string[] = [];
  for (let i = 0; i < 200; i++) {
    const held = await credentialEnv(b);
    const [got] = await Promise.allSettled([credentialEnv(a), held.cleanup()]);
    if (got.status === 'rejected') {
      failures.push(`round ${i}: ${String(got.reason)}`);
      continue;
    }
    const script = got.value.additions.find((kv) => kv.startsWith('GIT_ASKPASS='))!.slice('GIT_ASKPASS='.length);
    const r = run(script, "Password for 'http://x': ");
    if (!r.ok || r.out.trim() !== a.secret) failures.push(`round ${i}: the helper no longer answers after the other's cleanup: ${r.out}`);
    await got.value.cleanup();
  }
  assert.deepEqual(failures.slice(0, 3), [], `${failures.length}/200 deliveries broke beside a concurrent cleanup`);
});

test('TestCredentialEnvSkipsNonHTTPRemotes', { timeout: 60_000 }, async (t) => {
  const { o, bare: barePath } = testOpts(t, 'wi_local');
  o.remoteURL = barePath; // local path: no credential consulted
  const { additions, cleanup } = await credentialEnv(o);
  t.after(() => cleanup());
  assert.equal(additions.length, 0, `local remote must not build an askpass helper: ${JSON.stringify(additions)}`);
});

// TestCredentialEnvRefusesEmptyGitDir (C6): without an external git-dir
// there is no askpass home the startup sweep covers, so the delivery is
// refused and nothing — no temp base, no script — is written anywhere.
test('TestCredentialEnvRefusesEmptyGitDir', { timeout: 60_000 }, async (t) => {
  const { o } = testOpts(t, 'wi_fallback');
  o.gitDir = '';
  o.remoteURL = 'http://127.0.0.1:1/wi_fallback.git';
  const tmp = tempDir(t);
  setEnv(t, 'TMPDIR', tmp);

  let additions: string[] = [];
  let err: unknown = null;
  try {
    const c = await credentialEnv(o);
    additions = c.additions;
    await c.cleanup();
  } catch (e) {
    err = e;
  }
  assert.ok(err !== null && additions.length === 0, `an empty GitDir must refuse the delivery: additions ${JSON.stringify(additions)} err ${String(err)}`);
  const ents = fs.readdirSync(tmp);
  assert.equal(ents.length, 0, `a refused delivery wrote ${ents.length} entr(ies) under the temp dir`);
});

// TestSweepAskpassRemovesCrashResidue: a killed daemon leaves one-shot
// askpass scripts (holding push secrets) under <gitRoot>/askpass; the
// startup sweep must remove them, leave unrelated entries alone, and be
// a no-op when the directory does not exist.
test('TestSweepAskpassRemovesCrashResidue', { timeout: 60_000 }, async (t) => {
  const { o } = testOpts(t, 'wi_sweep');
  const gitRoot = path.dirname(o.gitDir); // <base>/git
  const askpassDir = path.join(gitRoot, 'askpass');
  fs.mkdirSync(askpassDir, { recursive: true, mode: 0o700 });
  const residue = path.join(askpassDir, 'askpass-wi_dead-0123456789abcdef');
  fs.writeFileSync(residue, '#!/bin/sh\nsecret\n', { mode: 0o700 });
  const unrelated = path.join(askpassDir, 'keep-me.txt');
  fs.writeFileSync(unrelated, 'x', { mode: 0o600 });

  await sweepAskpass(gitRoot);
  assert.ok(!fs.existsSync(residue), 'the crash-residue script must be swept');
  assert.ok(fs.existsSync(unrelated), 'unrelated entries must survive the sweep');
  // a gitRoot without an askpass dir is a clean no-op, not an error
  await sweepAskpass(path.join(tempDir(t), 'absent'));
});

test('TestPushArgsNeverCarrySecret', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, bare: barePath } = testOpts(t, 'wi_argv');
  mkBare(barePath, false);
  await mkCapsule(o);

  // Go's gitArgsProbe: observe every git argv the module builds
  const seen: string[][] = [];
  const wrappedGit = seams.git;
  const wrappedTimedCtx = seams.gitTimedCtx;
  seams.git = (env, dir, ...args) => {
    seen.push([...args]);
    return wrappedGit(env, dir, ...args);
  };
  seams.gitTimedCtx = (signal, timeoutMs, env, dir, ...args) => {
    seen.push([...args]);
    return wrappedTimedCtx(signal, timeoutMs, env, dir, ...args);
  };
  t.after(() => {
    seams.git = wrappedGit;
    seams.gitTimedCtx = wrappedTimedCtx;
  });

  writeDirty(o, 'a.txt', 'a\n');
  const r = await commitPush(null, o, 'one');
  assert.ok(r.err === null && r.pushed, `CommitPush = (${r.pushed}, ${r.err})`);
  let sawPush = false;
  for (const args of seen) {
    for (const a of args) {
      assert.ok(!a.includes(o.secret), `secret found in git argv ${JSON.stringify(args)}`);
      if (a.includes('HEAD:refs/heads/main')) sawPush = true;
    }
  }
  assert.ok(sawPush, 'the push must carry the refspec');
});

// startGitHTTP serves git http-backend over plain http:// with basic auth.
async function startGitHTTP(t: TestContext, root: string): Promise<string> {
  const user = 'wi_http';
  const pass = 'http-push-secret';
  const srv = http.createServer((req, res) => {
    const auth = req.headers.authorization ?? '';
    let u = '';
    let p = '';
    let ok = false;
    if (auth.toLowerCase().startsWith('basic ')) {
      const dec = Buffer.from(auth.slice('basic '.length), 'base64').toString('utf8');
      const i = dec.indexOf(':');
      if (i >= 0) {
        u = dec.slice(0, i);
        p = dec.slice(i + 1);
        ok = true;
      }
    }
    if (!ok || u !== user || p !== pass) {
      req.resume();
      res.writeHead(401, {
        'WWW-Authenticate': 'Basic realm="pf-test"',
        'Content-Type': 'text/plain; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end('authentication required\n');
      return;
    }
    const url = req.url ?? '/';
    const q = url.indexOf('?');
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: q >= 0 ? url.slice(0, q) : url,
      REQUEST_METHOD: req.method ?? 'GET',
      QUERY_STRING: q >= 0 ? url.slice(q + 1) : '',
      REMOTE_ADDR: '127.0.0.1',
      REMOTE_USER: user,
      CONTENT_TYPE: req.headers['content-type'] ?? '',
    };
    // Go's r.ContentLength: the header's value, 0 for a body-less GET, -1 (unset) when unknown
    const cl = req.headers['content-length'];
    if (cl !== undefined) env.CONTENT_LENGTH = cl;
    else if (req.headers['transfer-encoding'] === undefined) env.CONTENT_LENGTH = '0';
    const cmd = spawn('git', ['http-backend'], { env, stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    cmd.stdout.on('data', (c: Buffer) => chunks.push(c));
    cmd.stdin.on('error', () => {});
    req.pipe(cmd.stdin);
    cmd.on('error', () => {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('http-backend failed\n');
    });
    cmd.on('close', (code) => {
      if (code !== 0) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('http-backend failed\n');
        return;
      }
      const out = Buffer.concat(chunks);
      let head = out;
      let body = Buffer.alloc(0);
      let i = out.indexOf('\r\n\r\n');
      if (i >= 0) {
        head = out.subarray(0, i);
        body = out.subarray(i + 4);
      } else if ((i = out.indexOf('\n\n')) >= 0) {
        head = out.subarray(0, i);
        body = out.subarray(i + 2);
      }
      let status = 200;
      for (const raw of head.toString('utf8').split('\n')) {
        const line = raw.trim();
        if (line === '') continue;
        if (line.startsWith('Status:')) {
          const code = Number.parseInt(line.slice('Status:'.length).trim(), 10);
          if (!Number.isNaN(code)) status = code;
          continue;
        }
        const c = line.indexOf(':');
        if (c >= 0) res.appendHeader(line.slice(0, c).trim(), line.slice(c + 1).trim());
      }
      res.writeHead(status);
      res.end(body);
    });
  });
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve());
  });
  t.after(
    () =>
      new Promise<void>((resolve) => {
        srv.closeAllConnections();
        srv.close(() => resolve());
      }),
  );
  return 'http://' + `127.0.0.1:${(srv.address() as AddressInfo).port}`;
}

// TestPushAndCloneOverHTTPWithCredential drives the whole chain against a
// REAL git http server: clone over http:// (the default stack's scheme)
// must receive the attempt credential through the askpass helper, and a
// CommitPush must reach the same server.
test('TestPushAndCloneOverHTTPWithCredential', { timeout: 120_000 }, async (t) => {
  setIdentity(t);
  const root = tempDir(t);
  const repo = path.join(root, 'wi_http.git');
  mustRun('git', 'init', '--bare', repo);
  mustRun('git', '--git-dir', repo, 'config', 'http.receivepack', 'true');
  mustRun('git', '--git-dir', repo, 'config', 'receive.advertisePushOptions', 'true');
  const url = await startGitHTTP(t, root);

  const base = tempDir(t);
  const o: Opts = {
    workItemID: 'wi_http',
    capsuleDir: path.join(base, 'capsules', 'wi_http'),
    gitDir: path.join(base, 'git', 'wi_http.git'),
    remoteURL: url + '/wi_http.git',
    username: 'wi_http',
    secret: 'http-push-secret',
  };
  fs.mkdirSync(path.dirname(o.capsuleDir), { recursive: true, mode: 0o755 });
  await clone(null, o); // clone over http:// must receive the credential
  writeDirty(o, 'http.txt', 'over http\n');
  const r = await commitPush(null, o, 'http push');
  assert.ok(r.err === null && r.pushed, `CommitPush over http:// = (${r.sha}, ${r.pushed}, ${r.err})`);
  const landed = run('git', '--git-dir', repo, 'rev-parse', '--verify', 'refs/heads/main');
  assert.ok(landed.ok && landed.out.trim() !== '', `the http push never landed: ${landed.out}`);

  // without a credential the same remote answers 401
  const noCred: Opts = {
    ...o,
    username: '',
    secret: '',
    capsuleDir: path.join(base, 'capsules', 'wi_http2'),
    gitDir: path.join(base, 'git', 'wi_http2.git'),
  };
  await assert.rejects(clone(null, noCred), 'clone without a credential must fail against the authed server');
});

// ---------------------------------------------------------------------------
// stale locks

test('TestCleanStaleLocksAges', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, bare: barePath } = testOpts(t, 'wi_locks');
  mkBare(barePath, false);
  await mkCapsule(o);
  const lockPath = path.join(o.gitDir, 'index.lock');

  // A YOUNG lock is left alone (git's lock content is a binary
  // in-progress index, not a PID — nothing proves its holder dead) and
  // the push against it fails loudly.
  fs.writeFileSync(lockPath, 'in-progress index (binary)', { mode: 0o644 });
  writeDirty(o, 'a.txt', 'a\n');
  const r1 = await commitPush(null, o, 'one');
  assert.notEqual(r1.err, null, 'a live young lock must surface as a push failure, not be deleted');
  assert.ok(fs.existsSync(lockPath), 'a young lock must NOT be removed');

  // An OLD lock (outlived the bound) is garbage by any honest reading:
  // removed, and the same CommitPush goes through.
  const past = (Date.now() - (staleLockAgeMs + 60_000)) / 1000;
  fs.utimesSync(lockPath, past, past);
  const r2 = await commitPush(null, o, 'one');
  assert.ok(r2.err === null && r2.pushed, `CommitPush after stale-lock removal = (${r2.sha}, ${r2.pushed}, ${r2.err})`);
  assert.ok(!fs.existsSync(lockPath), 'the stale lock must be removed');
});

// ---------------------------------------------------------------------------
// Clone: the external git-dir layout in one git call

// Clone lays the capsule out with its git-dir EXTERNAL (a .git pointer
// file, no inner git-dir) on main — from an empty remote (aihub's fresh
// bare repo) and from one with history.
test('TestCloneSeparatesGitDirOnMain', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  for (const withHistory of [false, true]) {
    const { o, bare: barePath } = testOpts(t, 'wi_clone');
    mkBare(barePath, false);
    // aihub's bare repos answer HEAD -> main (aihub/git/repo.go)
    mustRun('git', '--git-dir', barePath, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    if (withHistory) {
      const { o: seed } = testOpts(t, 'wi_clone_seed');
      seed.remoteURL = barePath;
      await mkCapsule(seed);
      writeDirty(seed, 'seed.txt', 'seed\n');
      const r = await commitPush(null, seed, 'seed');
      assert.ok(r.err === null && r.pushed, `seed push: ${r.err}`);
    }
    fs.rmSync(o.capsuleDir, { recursive: true, force: true });
    await clone(null, o).catch((err: unknown) => assert.fail(`Clone (history=${withHistory}): ${String(err)}`));
    assert.ok(isPointerFile(o.capsuleDir), '.git must be a pointer file');
    assert.ok(dirExists(o.gitDir), `external git-dir missing at ${o.gitDir}`);
    const s = await seams.git(optsEnv(o), o.capsuleDir, 'symbolic-ref', 'HEAD');
    assert.ok(s.err === null && s.out.trim() === 'refs/heads/main', `working branch = ${JSON.stringify(s.out)} (${s.err}), want refs/heads/main`);
    if (withHistory) {
      assert.ok(fs.existsSync(path.join(o.capsuleDir, 'seed.txt')), 'the clone did not check the history out');
    }
  }
});

// repo review 2026-10-16 B-15: the chain push runs under the per-WI lock
// and must be bounded — a hung remote (here: a pre-receive hook that
// never returns) fails the push after chainRemoteTimeout, its process
// group killed, instead of holding the lock forever.
test('TestChainPushIsBounded', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, bare: barePath } = testOpts(t, 'wi_hang');
  mkBare(barePath, false);
  const marker = hangingHook(t, barePath);
  await mkCapsule(o);
  writeDirty(o, 'f.txt', 'x\n');
  const old = seams.chainRemoteTimeoutMs;
  seams.chainRemoteTimeoutMs = 1000;
  t.after(() => {
    seams.chainRemoteTimeoutMs = old;
  });
  const start = Date.now();
  const r = await commitPush(null, o, 'observe: hang');
  assert.ok(r.err !== null && !r.pushed, `a hung remote must fail the push: pushed=${r.pushed} err=${r.err}`);
  const took = Date.now() - start;
  assert.ok(took <= 20_000, `push took ${took}ms: not bounded`);
  // the lock is free again
  const rel = await lockWithin(o.workItemID, 5000);
  assert.ok(rel, 'the per-WI lock is still held after the bounded push');
  rel();
  await sleeperGone(marker, 'the push timeout');
});

// The publish context bounds the chain push: when it ends, the hung git
// process group is killed and the per-WI lock is free before CommitPush
// returns — no push outlives its caller (chainRemoteTimeout stays at its
// 10-minute default here).
test('TestCommitPushContextKillsTheHungPush', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, bare: barePath } = testOpts(t, 'wi_ctxhang');
  mkBare(barePath, false);
  const marker = hangingHook(t, barePath);
  await mkCapsule(o);
  writeDirty(o, 'f.txt', 'x\n');
  const signal = AbortSignal.timeout(1000);
  const start = Date.now();
  const r = await commitPush(signal, o, 'observe: hang');
  assert.ok(r.err !== null && !r.pushed, `an ended context must fail the push: pushed=${r.pushed} err=${r.err}`);
  const took = Date.now() - start;
  assert.ok(took <= 20_000, `push took ${took}ms after its context ended`);
  const rel = await lockWithin(o.workItemID, 5000);
  assert.ok(rel, 'the per-WI lock is still held after CommitPush returned');
  rel();
  await sleeperGone(marker, 'the ended context');
});

// A lost ref-transaction race (an overlapping push of the same ref won)
// is not permanent: the next push re-advertises and lands, so a close
// must retry it rather than give the push up.
test('TestRefCasRejectionIsNotPermanent', { timeout: 10_000 }, () => {
  const cas = new PfError(
    ERROR_CODES.ErrGitInternal,
    "error: cannot lock ref 'refs/heads/main': is at 1 but expected 2\n ! [remote rejected] HEAD -> main (failed to update ref)",
  );
  assert.ok(!isPermanentPushRejection(cas), 'a lost ref-transaction race must not classify as permanent');
  const hook = new PfError(ERROR_CODES.ErrGitInternal, ' ! [remote rejected] HEAD -> main (pre-receive hook declined)');
  assert.ok(isPermanentPushRejection(hook), 'a hook refusal stays permanent');
});

// repo review 2026-10-16 V-5: the operator's global git config must not
// reroute the credentialed chain push (url.*.insteadOf) — it reads no
// system/global config, like the carrier lane.
test('TestChainPushIgnoresGlobalGitConfig', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, bare: barePath } = testOpts(t, 'wi_insteadof');
  const bare = mkBare(barePath, true);
  const decoy = path.join(tempDir(t), 'decoy.git');
  mkBare(decoy, false);
  const cfg = '[url "' + decoy + '"]\n\tinsteadOf = ' + barePath + '\n';
  const gc = path.join(tempDir(t), 'gitconfig');
  fs.writeFileSync(gc, cfg, { mode: 0o644 });
  setEnv(t, 'GIT_CONFIG_GLOBAL', gc); // the operator's global config
  await mkCapsule(o);
  writeDirty(o, 'f.txt', 'x\n');
  const r = await commitPush(null, o, 'observe: v1');
  assert.ok(r.err === null && r.pushed, `CommitPush: pushed=${r.pushed} err=${r.err}`);
  assert.ok(bare.commits() >= 1, `the real hub repo did not receive the push (${bare.commits()} commits)`);
  const d = run('git', '--git-dir', decoy, 'rev-parse', '-q', '--verify', 'refs/heads/main');
  assert.ok(!d.ok, `the push was rerouted to the decoy by ~/.gitconfig: ${d.out}`);
});

// hub transfers abort on a stalled HTTP transfer (review nit on V-5).
test('TestHubEnvBoundsStalledTransfers', { timeout: 10_000 }, async (t) => {
  setEnv(t, 'GIT_HTTP_LOW_SPEED_LIMIT', '1');
  const gitRoot = path.join(tempDir(t), 'git');
  const list = await hubEnv(
    { workItemID: '', capsuleDir: '', gitDir: path.join(gitRoot, 'wi_env.git'), remoteURL: '', username: '', secret: '' },
    false,
    null,
  );
  const env = '\n' + list.join('\n') + '\n';
  for (const want of ['\nGIT_HTTP_LOW_SPEED_LIMIT=1000\n', '\nGIT_HTTP_LOW_SPEED_TIME=60\n', '\nGIT_CONFIG_GLOBAL=' + path.join(gitRoot, 'empty.config') + '\n']) {
    assert.ok(env.includes(want), `hubEnv lacks ${JSON.stringify(want)}`);
  }
  assert.ok(!env.includes('\nGIT_CONFIG_GLOBAL=/dev/null\n'), 'hubEnv must not point the global config at /dev/null');
  assert.ok(!env.includes('GIT_HTTP_LOW_SPEED_LIMIT=1\n'), 'an inherited GIT_* value must not survive');
});

// An in-flight atomicfile temp file (the driver writing execution.json or
// a transcript copy during a publish) is never content: `add -A` skips it,
// so one vanishing between status and add cannot fail the publish. The
// exclusion lives in the git-dir, not in the tracked .gitignore.
test('TestCommitPushSkipsInFlightTempFiles', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, bare: barePath } = testOpts(t, 'wi_tmp');
  mkBare(barePath, true);
  await mkCapsule(o);
  writeDirty(o, 'a.txt', 'a\n');
  fs.mkdirSync(path.join(o.capsuleDir, 'runtime-state'), { recursive: true, mode: 0o755 });
  writeDirty(o, 'runtime-state/.execution.json.12345.tmp', '{}');
  writeDirty(o, '.x.98.tmp', 'x');
  let r = await commitPush(null, o, 'observe: v1');
  assert.ok(r.err === null && r.pushed, `CommitPush: pushed=${r.pushed} err=${r.err}`);
  const out = mustRun('git', '--git-dir', barePath, 'ls-tree', '-r', '--name-only', 'main');
  assert.ok(!out.includes('.tmp') && out.includes('a.txt'), `published tree:\n${out}\nwant a.txt and no temp file`);
  r = await commitPush(null, o, 'observe: v2');
  assert.ok(r.err === null && r.pushed, `second CommitPush (exclude already present): pushed=${r.pushed} err=${r.err}`);
  let raw = '';
  try {
    raw = fs.readFileSync(path.join(o.capsuleDir, '.gitignore'), 'utf8');
  } catch {
    // no tracked .gitignore at all
  }
  assert.ok(!raw.includes('.tmp'), 'the tracked .gitignore must not change');
});

// TestLockMapReleasesEntries pins A2: a released per-WI lock leaves no map
// entry behind, and concurrent holders of one id share one mutex whose
// entry survives until the last of them releases.
test('TestLockMapReleasesEntries', { timeout: 30_000 }, async () => {
  const base = lockEntries();
  for (let i = 0; i < 50; i++) {
    (await lock(`wi_lockmap_${i}`))();
  }
  assert.equal(lockEntries(), base, 'lock map entries after 50 released locks');
  const release = await lock('wi_lockmap_shared');
  let got: (() => void) | null = null;
  // lock() counts its waiter on the shared entry before its first await —
  // Go's poll for refs == 2 (the map itself is module-private in TS; the
  // count is observed below: the entry outlives the first release)
  const acquired = lock('wi_lockmap_shared').then((r) => (got = r));
  assert.equal(lockEntries(), base + 1, 'the waiter must share the holder entry, not add one');
  await sleep(20);
  assert.equal(got, null, 'the second holder got the lock while the first still holds it');
  release();
  assert.equal(lockEntries(), base + 1, 'the shared entry vanished on the first release while a waiter is registered');
  const second = await acquired;
  assert.equal(lockEntries(), base + 1, 'the shared entry vanished while a holder remains');
  second();
  assert.equal(lockEntries(), base, 'lock map entries after the last release');
});
