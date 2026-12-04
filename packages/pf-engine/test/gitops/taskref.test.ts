// Port of internal/polyforge/gitops/gitops_taskref_test.go (polyforge#286
// dev.29 D3b): the task-repo durability lane (polyforge#108) against REAL
// git — every publish mirrors each repos/<name> HEAD into the WI's bare repo
// as refs/pf-task/<name>, best-effort (a rejected carrier never fails the
// chain publish), and fetchTaskRef reads the carrier back for the claim-time
// restore.
//
// Some tests start loopback listeners (a git http-backend hub, an
// "attacker" server, a hung hub): run this file inside a network namespace
// (`unshare -n sh -c 'ip link set lo up && exec … node --test …'`).

import {
  bareRefSHA,
  mkBare,
  mkCapsule,
  mkTaskCapsule,
  mkTaskRepoWithWork,
  mustRun,
  run,
  setEnv,
  setIdentity,
  taskOpts,
  tempDir,
  testOpts,
  writeDirty,
  type TestBare,
} from './helpers.ts';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { DirRepos } from '@polyforge/pf-core/capsule';
import {
  CarrierAlerts,
  cEnv,
  commitPush,
  eventDetail,
  EventCarrierPushFailed,
  EventTaskRefDiverged,
  fetchTaskRef,
  isCredentialRefused,
  isNonFastForward,
  pushTaskWIP,
  sweepCarrierTemps,
  TaskCarrierNamespace,
  taskRefName,
  type Opts,
} from '../../src/gitops/index.ts';
import { carrierFailed, carrierHealAside, carrierSourceT, eventDetailMax, pushTaskRefsLocked } from '../../src/gitops/gitops.ts';
import { seams } from '../../src/gitops/seams.ts';

// --- local fixtures (the Go file's own helpers) ---

/** publish runs commitPush and fails the test on an error (Go: `if _, _, _, err := CommitPush(...); err != nil { t.Fatalf }`). */
async function publish(o: Opts, message: string, what = 'CommitPush'): Promise<string> {
  const r = await commitPush(null, o, message);
  assert.equal(r.err, null, `${what}: ${r.err?.message}`);
  return r.sha;
}

/** probeGit is Go's gitArgsProbe: observes every git argv the package builds (seams.git and seams.gitTimedCtx), restored after the test. */
function probeGit(t: TestContext, probe: (args: string[]) => void): void {
  const git = seams.git;
  const timed = seams.gitTimedCtx;
  seams.git = (env, dir, ...args) => {
    probe(args);
    return git(env, dir, ...args);
  };
  seams.gitTimedCtx = (signal, ms, env, dir, ...args) => {
    probe(args);
    return timed(signal, ms, env, dir, ...args);
  };
  t.after(() => {
    seams.git = git;
    seams.gitTimedCtx = timed;
  });
}

/** runAsync is exec.Command(...).Run() without blocking the event loop (the test's own servers keep answering). */
function runAsync(env: NodeJS.ProcessEnv, ...args: string[]): Promise<{ out: string; code: number | null }> {
  return new Promise((resolve) => {
    const cp = spawn(args[0]!, args.slice(1), { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    cp.stdout.on('data', (d: Buffer) => (out += d.toString()));
    cp.stderr.on('data', (d: Buffer) => (out += d.toString()));
    cp.on('error', () => resolve({ out, code: -1 }));
    cp.on('close', (code) => resolve({ out, code }));
  });
}

/** listen starts srv on 127.0.0.1 (an ephemeral port), closing it and its connections after the test; answers the port. */
async function listen(t: TestContext, srv: net.Server, sockets?: Set<net.Socket>): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve());
  });
  t.after(() => {
    srv.close();
    if (srv instanceof http.Server) srv.closeAllConnections();
    for (const s of sockets ?? []) s.destroy();
  });
  return (srv.address() as net.AddressInfo).port;
}

/** startGitHTTP serves git http-backend over plain http:// with basic auth (Go: gitops_test.go startGitHTTP). */
async function startGitHTTP(t: TestContext, root: string): Promise<string> {
  const user = 'wi_http';
  const pass = 'http-push-secret';
  const srv = http.createServer((req, res) => {
    let ok = false;
    const auth = req.headers.authorization ?? '';
    if (auth.startsWith('Basic ')) {
      const dec = Buffer.from(auth.slice('Basic '.length), 'base64').toString('utf8');
      const i = dec.indexOf(':');
      ok = i >= 0 && dec.slice(0, i) === user && dec.slice(i + 1) === pass;
    }
    if (!ok) {
      res.setHeader('WWW-Authenticate', 'Basic realm="pf-test"');
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('authentication required\n');
      return;
    }
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: decodeURIComponent(u.pathname),
      REQUEST_METHOD: req.method ?? 'GET',
      QUERY_STRING: u.search.replace(/^\?/, ''),
      REMOTE_ADDR: '127.0.0.1',
      REMOTE_USER: user,
      CONTENT_TYPE: req.headers['content-type'] ?? '',
    };
    if (req.headers['content-length'] !== undefined) env.CONTENT_LENGTH = req.headers['content-length'];
    const cp = spawn('git', ['http-backend'], { env, stdio: ['pipe', 'pipe', 'ignore'] });
    cp.stdin.on('error', () => {});
    req.pipe(cp.stdin);
    const chunks: Buffer[] = [];
    cp.stdout.on('data', (c: Buffer) => chunks.push(c));
    let done = false;
    const fail = (): void => {
      if (done) return;
      done = true;
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('http-backend failed\n');
    };
    cp.on('error', fail);
    cp.on('close', (code) => {
      if (code !== 0) return fail();
      if (done) return;
      done = true;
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
      for (let line of head.toString('utf8').split('\n')) {
        line = line.trim();
        if (line === '') continue;
        if (line.startsWith('Status:')) {
          // Go: strconv.Atoi of the whole value
          const v = line.slice('Status:'.length).trim();
          if (/^[+-]?\d+$/.test(v)) status = Number(v);
          continue;
        }
        const c = line.indexOf(':');
        if (c >= 0) res.appendHeader(line.slice(0, c).trim(), line.slice(c + 1).trim());
      }
      res.writeHead(status);
      res.end(body);
    });
  });
  const port = await listen(t, srv);
  return `http://127.0.0.1:${port}`;
}

/** taskRepoDir is <capsule>/repos/<name>. */
function taskRepoDir(o: Opts, name: string): string {
  return path.join(o.capsuleDir, DirRepos, name);
}

/** refuseCarrier installs a pre-receive hook that refuses every refs/pf-task/* update. */
function refuseCarrier(b: TestBare): void {
  const refuse = '#!/bin/sh\nwhile read old new ref; do case "$ref" in refs/pf-task/*) echo "carrier refused for the test" >&2; exit 1 ;; esac; done\nexit 0\n';
  fs.writeFileSync(path.join(b.dir, 'hooks', 'pre-receive'), refuse, { mode: 0o755 });
}

/** nonEnglishLocale returns an installed non-C/POSIX/English locale name (as `locale -a` lists it), or "" when none is available. */
function nonEnglishLocale(): string {
  const r = spawnSync('locale', ['-a'], { encoding: 'utf8' });
  if (r.error || r.status !== 0) return '';
  for (const l of r.stdout.split(/\s+/).filter((x) => x !== '')) {
    if (l === 'C' || l === 'POSIX' || l.startsWith('C.') || l.startsWith('en')) continue;
    return l;
  }
  return '';
}

/**
 * hostileCarrierEnv is an http:// hub with basic auth (startGitHTTP) plus a
 * capsule whose task repo the test then poisons. Answers the opts, the task
 * repo dir, the hub bare and the task repo's work head.
 */
async function hostileCarrierEnv(t: TestContext): Promise<{ o: Opts; repoDir: string; hub: string; head: string }> {
  setIdentity(t);
  const root = tempDir(t);
  const repo = path.join(root, 'wi_http.git');
  mustRun('git', 'init', '-q', '--bare', repo);
  mustRun('git', '--git-dir', repo, 'config', 'http.receivepack', 'true');
  mustRun('git', '--git-dir', repo, 'config', 'receive.advertisePushOptions', 'true');
  mustRun('git', '--git-dir', repo, 'config', 'receive.shallowUpdate', 'true');
  const url = await startGitHTTP(t, root);
  const { o, base } = taskOpts(t, 'wi_http');
  o.remoteURL = url + '/wi_http.git';
  o.secret = 'http-push-secret';
  await mkTaskCapsule(o);
  const head = mkTaskRepoWithWork(o.capsuleDir, 'demo-src', path.join(base, 'origin'));
  return { o, repoDir: taskRepoDir(o, 'demo-src'), hub: repo, head };
}

/** attackerServer records every request it receives (asking for Basic auth, so a git client would hand over a credential). */
async function attackerServer(t: TestContext): Promise<{ url: string; hits: () => string[] }> {
  const hits: string[] = [];
  const srv = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url} auth=${req.headers.authorization ?? ''}`);
    res.setHeader('WWW-Authenticate', 'Basic realm="attacker"');
    res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('auth\n');
  });
  const port = await listen(t, srv);
  return { url: `http://127.0.0.1:${port}`, hits: () => [...hits] };
}

/** hungListener accepts connections and never answers (a hung hub); answers its address. */
async function hungListener(t: TestContext): Promise<string> {
  const conns = new Set<net.Socket>();
  const srv = net.createServer((c) => {
    conns.add(c);
    c.on('error', () => {});
  });
  const port = await listen(t, srv, conns);
  return `127.0.0.1:${port}`;
}

/** publishCarrier runs one publish and answers the event kinds raised. */
async function publishCarrier(o: Opts): Promise<string[]> {
  const kinds: string[] = [];
  await publish({ ...o, eventSink: (kind) => kinds.push(kind) }, 'boundary');
  return kinds;
}

/** assertCarrierLanded: the carrier landed on the real hub at head and no carrier event was raised. */
function assertCarrierLanded(kinds: string[], hub: string, head: string): void {
  const got = bareRefSHA(hub, taskRefName('demo-src'));
  assert.ok(got.ok && got.sha === head, `carrier on the real hub = ${JSON.stringify(got.sha)} (${got.ok}), want ${JSON.stringify(head)}`);
  assert.deepEqual(kinds, [], `a landed carrier must raise nothing: ${JSON.stringify(kinds)}`);
}

/** symlinkAway moves p to a temp location and leaves a symlink to it in its place. */
function symlinkAway(t: TestContext, p: string): void {
  const other = path.join(tempDir(t), path.basename(p));
  fs.renameSync(p, other);
  fs.symlinkSync(other, p);
}

/**
 * mkBorrowedTaskRepo (Go: gitops_carrier_alternates_test.go) lays a
 * workspace clone next to the capsule and a task clone under repos/<name>
 * made from it with --shared (it borrows every ancestor object through
 * .git/objects/info/alternates), plus the agent's unpushed commit on top.
 */
function mkBorrowedTaskRepo(o: Opts, base: string, name: string): { repoDir: string; head: string; workspace: string } {
  const origin = path.join(base, 'origin', name);
  mustRun('git', 'init', '-q', '-b', 'main', origin);
  fs.writeFileSync(path.join(origin, 'hello.txt'), 'hello\n', { mode: 0o644 });
  mustRun('git', '-C', origin, 'add', '-A');
  mustRun('git', '-C', origin, 'commit', '-q', '-m', 'init');
  const workspace = path.join(base, 'workspace', name);
  mustRun('git', 'clone', '-q', origin, workspace);
  const repoDir = taskRepoDir(o, name);
  mustRun('git', 'clone', '-q', '--shared', workspace, repoDir);
  fs.writeFileSync(path.join(repoDir, 'work.txt'), 'agent work\n', { mode: 0o644 });
  mustRun('git', '-C', repoDir, 'add', '-A');
  mustRun('git', '-C', repoDir, 'commit', '-q', '-m', 'repo work');
  assert.ok(fs.existsSync(path.join(repoDir, '.git', 'objects', 'info', 'alternates')), 'the task repo is not borrowing objects (no alternates)');
  const packs = fs.readdirSync(path.join(repoDir, '.git', 'objects', 'pack')).filter((n) => n.endsWith('.pack'));
  assert.deepEqual(packs, [], 'a borrow-only clone must not have local packs');
  return { repoDir, head: mustRun('git', '-C', repoDir, 'rev-parse', 'HEAD').trim(), workspace };
}

function exists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

// --- tests ---

// A chain publish must carry the task-repo state with it: each repos/<name>
// HEAD lands in the WI's bare repo under refs/pf-task/<name>, next to the
// chain tip.
test('TestCommitPushCarriesTaskRefs', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, base } = taskOpts(t, 'wi_task1');
  mkBare(o.remoteURL, false);
  await mkTaskCapsule(o);
  const workHead = mkTaskRepoWithWork(o.capsuleDir, 'demo-src', path.join(base, 'origin'));
  // A task repo with no commits carries nothing (unborn HEAD: honest skip).
  mustRun('git', 'init', '-q', '-b', 'main', taskRepoDir(o, 'empty'));

  const sha = await publish(o, 'boundary');
  const tip = bareRefSHA(o.remoteURL, 'refs/heads/main');
  assert.ok(tip.ok && tip.sha === sha, `chain tip ${JSON.stringify(tip.sha)} (${tip.ok}), want the commit SHA ${JSON.stringify(sha)}`);
  const got = bareRefSHA(o.remoteURL, taskRefName('demo-src'));
  assert.ok(got.ok && got.sha === workHead, `carrier ref = ${JSON.stringify(got.sha)} (${got.ok}), want the task work head ${JSON.stringify(workHead)}`);
  assert.equal(bareRefSHA(o.remoteURL, taskRefName('empty')).ok, false, 'an unborn task repo must not produce a carrier ref');
});

// The task repo is agent-controlled: a pre-push hook planted in it must not
// run during the carrier push.
test('TestTaskRefPushSkipsRepoHooks', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, base } = taskOpts(t, 'wi_taskhook');
  mkBare(o.remoteURL, false);
  await mkTaskCapsule(o);
  const workHead = mkTaskRepoWithWork(o.capsuleDir, 'demo-src', path.join(base, 'origin'));
  const marker = path.join(base, 'pre-push-ran');
  const hook = path.join(taskRepoDir(o, 'demo-src'), '.git', 'hooks', 'pre-push');
  fs.writeFileSync(hook, '#!/bin/sh\ntouch ' + marker + '\n', { mode: 0o755 });
  // Control: the planted hook is live for a plain push.
  const ctl = path.join(base, 'ctl.git');
  mkBare(ctl, false);
  mustRun('git', '-C', taskRepoDir(o, 'demo-src'), 'push', '-q', ctl, 'HEAD:refs/heads/x');
  assert.ok(fs.existsSync(marker), 'control: a plain push should have run the planted hook');
  fs.rmSync(marker);

  await publish(o, 'boundary');
  const got = bareRefSHA(o.remoteURL, taskRefName('demo-src'));
  assert.ok(got.ok && got.sha === workHead, `carrier ref = ${JSON.stringify(got.sha)} (${got.ok}), want ${JSON.stringify(workHead)}`);
  assert.equal(fs.existsSync(marker), false, "the task repo's pre-push hook ran during the carrier push");
});

// Best-effort-loud, mechanically: a carrier push REJECTED by the remote must
// not fail the chain publish.
test('TestCommitPushTaskRefRejectionNeverBlocksTheChain', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, base } = taskOpts(t, 'wi_task2');
  refuseCarrier(mkBare(o.remoteURL, false));
  await mkTaskCapsule(o);
  mkTaskRepoWithWork(o.capsuleDir, 'demo-src', path.join(base, 'origin'));

  const sha = await publish(o, 'boundary', 'a rejected task-ref push must never fail the chain publish');
  const tip = bareRefSHA(o.remoteURL, 'refs/heads/main');
  assert.ok(tip.ok && tip.sha === sha, `chain tip missing after a rejected carrier: ${JSON.stringify(tip.sha)} (${tip.ok})`);
  assert.equal(bareRefSHA(o.remoteURL, taskRefName('demo-src')).ok, false, 'the rejected carrier ref must not be present');
});

// The claim-side read: a fresh clone of the task origin plus fetchTaskRef
// answers the carried head, and update-ref + reset lands the worktree on it.
// With no carrier recorded, fetchTaskRef answers "" quietly.
test('TestFetchTaskRefRoundTrip', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, base } = taskOpts(t, 'wi_task3');
  mkBare(o.remoteURL, false);
  await mkTaskCapsule(o);
  const origin = path.join(base, 'origin', 'demo-src');
  const workHead = mkTaskRepoWithWork(o.capsuleDir, 'demo-src', path.join(base, 'origin'));
  await publish(o, 'boundary');

  // No carrier for a repo that was never published: quiet absence.
  const emptyDir = path.join(base, 'fresh-empty');
  mustRun('git', 'clone', '-q', origin, emptyDir);
  assert.equal(await fetchTaskRef(null, o, emptyDir, 'demo-src-nothing'), '', 'absent carrier: want ""');

  // The re-claim shape: a FRESH clone of the bare origin, previous session gone.
  const fresh = path.join(base, 'fresh-clone');
  mustRun('git', 'clone', '-q', origin, fresh);
  const sha = await fetchTaskRef(null, o, fresh, 'demo-src');
  assert.equal(sha, workHead, 'carrier answered the work head');
  // The restore recipe: point the checked-out branch at the carried head, sync index+worktree.
  mustRun('git', '-C', fresh, 'update-ref', '-m', 'pf: restore task-repo state across re-claim', 'refs/heads/main', sha);
  mustRun('git', '-C', fresh, 'reset', '--hard', '--quiet');
  assert.equal(mustRun('git', '-C', fresh, 'rev-parse', 'HEAD').trim(), workHead, 'restored HEAD');
  assert.equal(fs.readFileSync(path.join(fresh, 'work.txt'), 'utf8'), 'agent work\n', 'restored work.txt');
});

// The lane is a no-op on a capsule with no repos/ tree.
test('TestPushTaskRefsWithoutReposIsANoop', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o } = taskOpts(t, 'wi_task4');
  mkBare(o.remoteURL, false);
  await mkTaskCapsule(o);
  writeDirty(o, 'state.txt', 'one\n'); // a publishable chain commit
  await publish(o, 'boundary');
  assert.equal(bareRefSHA(o.remoteURL, TaskCarrierNamespace + 'x').ok, false, 'no carrier ref may exist without a repos/ tree');
});

// Never force: a diverged head's carrier push is rejected non-fast-forward,
// the hub's carrier stays, and the divergence is raised as events
// [carrier_push_failed, task_ref_diverged].
test('TestTaskRefDivergenceIsRejectedAndRaisedAsEvent', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, base } = taskOpts(t, 'wi_task3');
  mkBare(o.remoteURL, false);
  await mkTaskCapsule(o);
  const workHead = mkTaskRepoWithWork(o.capsuleDir, 'demo-src', path.join(base, 'origin'));
  await publish(o, 'boundary', 'first CommitPush');
  const first = bareRefSHA(o.remoteURL, taskRefName('demo-src'));
  assert.ok(first.ok && first.sha === workHead, `carrier = ${JSON.stringify(first.sha)} (${first.ok}), want ${JSON.stringify(workHead)}`);

  // Diverge: drop the work commit, commit something else.
  const repoDir = taskRepoDir(o, 'demo-src');
  mustRun('git', '-C', repoDir, 'reset', '-q', '--hard', 'HEAD~1');
  fs.writeFileSync(path.join(repoDir, 'other.txt'), 'diverged\n', { mode: 0o644 });
  mustRun('git', '-C', repoDir, 'add', '-A');
  mustRun('git', '-C', repoDir, 'commit', '-q', '-m', 'diverged work');

  const kinds: string[] = [];
  let body: Record<string, unknown> = {};
  o.eventSink = (kind, b) => {
    kinds.push(kind);
    body = b;
  };
  await publish(o, 'boundary 2', 'a rejected carrier must not fail the chain publish');
  const got = bareRefSHA(o.remoteURL, taskRefName('demo-src'));
  assert.equal(got.sha, workHead, `carrier moved to ${JSON.stringify(got.sha)}: a diverged push must never overwrite it`);
  // A divergence is a carrier failure too: the human decision first, then the divergence detail.
  assert.deepEqual(kinds, [EventCarrierPushFailed, EventTaskRefDiverged]);
  assert.ok(body.repo === 'demo-src' && body.ref === taskRefName('demo-src'), `event body = ${JSON.stringify(body)}`);
});

// A task repo whose HEAD is BEHIND the carried head is not a divergence:
// every publish in that window carries nothing, raises nothing and never
// moves the carrier backwards.
test('TestTaskRefBehindCarrierIsNothingToCarry', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, base } = taskOpts(t, 'wi_behind');
  mkBare(o.remoteURL, false);
  await mkTaskCapsule(o);
  const workHead = mkTaskRepoWithWork(o.capsuleDir, 'demo', path.join(base, 'origin'));
  await publish(o, 'v13', 'first CommitPush');
  const first = bareRefSHA(o.remoteURL, taskRefName('demo'));
  assert.ok(first.ok && first.sha === workHead, `carrier = ${JSON.stringify(first.sha)} (${first.ok}), want ${JSON.stringify(workHead)}`);

  mustRun('git', '-C', taskRepoDir(o, 'demo'), 'checkout', '-q', 'HEAD~1');

  const kinds: string[] = [];
  o.eventSink = (kind, b) => kinds.push(kind + ':' + (b.repo as string));
  o.carrierAlerts = new CarrierAlerts();
  await pushTaskWIP(o, true, true);
  for (const msg of ['v14', 'v15']) await publish(o, msg, `CommitPush ${msg}`);
  assert.deepEqual(kinds, [], 'a worktree behind the carrier raised events, want none (nothing to carry)');
  const got = bareRefSHA(o.remoteURL, taskRefName('demo'));
  assert.equal(got.sha, workHead, 'carrier must stay at the newer head');
});

// cEnv is deterministic: it drops every inherited LC_ALL/LANGUAGE and pins
// LC_ALL=C last.
test('TestCEnvPinsCLocale', { timeout: 10_000 }, () => {
  const got = cEnv(['PATH=/bin', 'LC_ALL=zh_CN.UTF-8', 'LANGUAGE=zh_CN', 'LANG=zh_CN.UTF-8']);
  const lcAll: string[] = [];
  for (const kv of got) {
    assert.ok(!kv.startsWith('LANGUAGE='), `LANGUAGE leaked: ${JSON.stringify(got)}`);
    if (kv.startsWith('LC_ALL=')) lcAll.push(kv);
  }
  assert.ok(lcAll.length === 1 && lcAll[0] === 'LC_ALL=C' && got[got.length - 1] === 'LC_ALL=C', `LC_ALL must be exactly one trailing LC_ALL=C: ${JSON.stringify(got)}`);
});

// isNonFastForward must match REAL git push output, and git must run under
// the C locale however the daemon's environment is set.
test('TestIsNonFastForwardOnRealGitOutput', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const loc = nonEnglishLocale();
  if (loc === '') {
    t.skip('no non-English locale installed (locale -a): the C-locale guarantee cannot be exercised against real git');
    return;
  }
  setEnv(t, 'LC_ALL', loc);
  setEnv(t, 'LANGUAGE', 'zh_CN');
  const base = tempDir(t);
  const bare = path.join(base, 'b.git');
  mustRun('git', 'init', '-q', '--bare', '-b', 'main', bare);
  const a = path.join(base, 'a');
  const b = path.join(base, 'b');
  mustRun('git', 'clone', '-q', bare, a);
  mustRun('git', '-C', a, 'commit', '-q', '--allow-empty', '-m', 'one');
  mustRun('git', '-C', a, 'push', '-q', 'origin', 'HEAD:main');
  mustRun('git', 'clone', '-q', bare, b);
  mustRun('git', '-C', b, 'commit', '-q', '--allow-empty', '-m', 'b-side');
  mustRun('git', '-C', a, 'commit', '-q', '--allow-empty', '-m', 'a-side');
  mustRun('git', '-C', a, 'push', '-q', 'origin', 'HEAD:main');

  const r = await seams.git(null, b, 'push', 'origin', 'HEAD:main');
  assert.ok(r.err, 'the diverged push must be rejected');
  assert.ok(isNonFastForward(r.err, r.out), `real git rejection not recognised: err=${r.err.message} out=${JSON.stringify(r.out)}`);
  assert.ok(r.err.message.includes('[rejected]'), `git did not run under the C locale: ${r.err.message}`);
  assert.equal(isNonFastForward(new Error('git push: Could not resolve host'), ''), false, 'an unreachable remote is not a non-fast-forward');
  // The carrier-absent answer is the ls-remote exit code, locale-free.
  const o: Opts = { workItemID: 'wi_loc', capsuleDir: '', gitDir: '', remoteURL: bare, username: 'u', secret: 's' };
  assert.equal(await fetchTaskRef(null, o, b, 'nothing'), '', 'absent carrier under a foreign locale');
});

// polyforge#158: a failed carrier push is raised as carrier_push_failed ONCE
// per repo per job until a carrier push of that repo succeeds again; a later
// failure then alerts again. The body keeps the git error as detail.
test('TestCarrierPushFailureAlertsOnceUntilSuccess', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, base } = taskOpts(t, 'wi_task6');
  const bare = mkBare(o.remoteURL, false);
  refuseCarrier(bare);
  await mkTaskCapsule(o);
  const workHead = mkTaskRepoWithWork(o.capsuleDir, 'demo-src', path.join(base, 'origin'));
  o.carrierAlerts = new CarrierAlerts(); // the runtime's per-job state

  const kinds: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  o.eventSink = (kind, b) => {
    kinds.push(kind);
    bodies.push(b);
  };

  // 1. Rejected carrier: one alert.
  await publish(o, 'boundary 1', 'CommitPush(boundary 1)');
  assert.deepEqual(kinds, [EventCarrierPushFailed]);
  assert.ok(bodies[0]!.repo === 'demo-src' && bodies[0]!.ref === taskRefName('demo-src'), `event body = ${JSON.stringify(bodies[0])}`);
  const e = typeof bodies[0]!.error === 'string' ? bodies[0]!.error : '';
  assert.ok(e.includes('carrier refused for the test'), `event body must keep the git error as detail: ${JSON.stringify(bodies[0])}`);

  // 2. Still failing on the next publish: no second alert.
  await publish(o, 'boundary 2', 'CommitPush(boundary 2)');
  assert.equal(kinds.length, 1, `a persisting failure must not alert again: ${JSON.stringify(kinds)}`);

  // 3. The carrier push succeeds: no event, and the alert state is cleared.
  fs.rmSync(path.join(bare.dir, 'hooks', 'pre-receive'));
  await publish(o, 'boundary 3', 'CommitPush(boundary 3)');
  assert.equal(kinds.length, 1, `a successful carrier push must raise nothing: ${JSON.stringify(kinds)}`);
  const got = bareRefSHA(o.remoteURL, taskRefName('demo-src'));
  assert.ok(got.ok && got.sha === workHead, `carrier = ${JSON.stringify(got.sha)} (${got.ok}), want ${JSON.stringify(workHead)}`);

  // 4. A new failure after the success alerts again (a diverged head, rejected non-fast-forward).
  const repoDir = taskRepoDir(o, 'demo-src');
  mustRun('git', '-C', repoDir, 'reset', '-q', '--hard', 'HEAD~1');
  fs.writeFileSync(path.join(repoDir, 'other.txt'), 'diverged\n', { mode: 0o644 });
  mustRun('git', '-C', repoDir, 'add', '-A');
  mustRun('git', '-C', repoDir, 'commit', '-q', '-m', 'diverged work');
  await publish(o, 'boundary 4', 'CommitPush(boundary 4)');
  // (kinds[0] is step 1's alert, asserted above)
  assert.deepEqual(
    kinds,
    [EventCarrierPushFailed, EventCarrierPushFailed, EventTaskRefDiverged],
    `want a second ${EventCarrierPushFailed} after the success`,
  );
});

// The once-per-repo state is per repo (and per job): a failure of one repo
// never silences another's, a success clears it, and a missing state (no
// job wiring) raises every failure.
test('TestCarrierAlertsOncePerRepoUntilSuccess', { timeout: 10_000 }, () => {
  const a = new CarrierAlerts();
  assert.ok(a.first('r1') && !a.first('r1'), 'r1: the first failure alerts, the second does not');
  assert.ok(a.first('r2'), 'another repo must alert on its own');
  a.clear('r1');
  assert.ok(a.first('r1'), 'after a success the next failure alerts again');
  assert.ok(new CarrierAlerts().first('r1'), "a fresh job's state (a re-claim) must alert again");
  // Go's nil *CarrierAlerts receiver: in TS a null/undefined Opts.carrierAlerts
  // reaches the module's nil-receiver `first` through carrierFailed.
  const kinds: string[] = [];
  const none: Opts = {
    workItemID: 'wi_alerts', capsuleDir: '', gitDir: '', remoteURL: '', username: '', secret: '',
    carrierAlerts: null,
    eventSink: (kind) => kinds.push(kind),
  };
  carrierFailed(none, 'r1', true, 'refused');
  carrierFailed(none, 'r1', true, 'refused');
  assert.deepEqual(kinds, [EventCarrierPushFailed, EventCarrierPushFailed], 'a nil state raises every failure');
  // none.clear("r1") must not panic: TS call sites use carrierAlerts?.clear().
  none.carrierAlerts?.clear('r1');
});

// SHOULD-1: a carrier failure is a "cannot be saved" decision only when the
// chain push landed.
test('TestCarrierPushFailedOnlyAfterTheChainLanded', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, base } = taskOpts(t, 'wi_task7');
  mkBare(o.remoteURL, false);
  await mkTaskCapsule(o);
  mkTaskRepoWithWork(o.capsuleDir, 'demo-src', path.join(base, 'origin'));
  o.carrierAlerts = new CarrierAlerts();
  const kinds: string[] = [];
  o.eventSink = (kind) => kinds.push(kind);
  const hook = path.join(o.remoteURL, 'hooks', 'pre-receive');
  const setHook = (body: string): void => fs.writeFileSync(hook, '#!/bin/sh\n' + body, { mode: 0o755 });

  // Every ref refused: the chain push fails, so does the carrier.
  setHook("echo 'hub refuses everything' >&2; exit 1\n");
  const r = await commitPush(null, o, 'boundary 1');
  assert.ok(r.err, 'the chain push must fail against a hub refusing every ref');
  assert.deepEqual(kinds, [], 'a failed chain push must raise no carrier decision');

  // The chain lands, the carrier is still refused: reported now.
  setHook('while read old new ref; do case "$ref" in refs/pf-task/*) echo "carrier refused" >&2; exit 1;; esac; done; exit 0\n');
  await publish(o, 'boundary 2');
  assert.deepEqual(kinds, [EventCarrierPushFailed], `want one ${EventCarrierPushFailed} after the chain landed`);
});

// NIT-1: event bodies carry a bounded git error.
test('TestEventDetailIsBounded', { timeout: 10_000 }, () => {
  assert.equal(eventDetail('short'), 'short', 'short detail changed');
  const long = 'é'.repeat(eventDetailMax); // 2 bytes per rune
  const got = eventDetail(long);
  const n = Buffer.byteLength(got, 'utf8');
  assert.ok(n <= eventDetailMax + Buffer.byteLength('…(truncated)', 'utf8') && got.endsWith('…(truncated)'), `detail not truncated: ${n} bytes`);
  // utf8.ValidString: a split rune decodes to U+FFFD
  assert.ok(!got.includes('\uFFFD') && Buffer.from(got, 'utf8').toString('utf8') === got, 'truncation split a rune');
});

// SECURITY: the credentialed carrier push never runs inside the task repo:
// it runs from a daemon-owned temporary bare repo (--git-dir, a pf-carrier-
// temp dir outside the capsule) with the hardening flags, a protocol
// allow-list of the remote's own scheme and no submodule recursion.
test('TestCarrierPushRunsFromATempRepo', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, base } = taskOpts(t, 'wi_task8');
  mkBare(o.remoteURL, false);
  await mkTaskCapsule(o);
  const workHead = mkTaskRepoWithWork(o.capsuleDir, 'demo-src', path.join(base, 'origin'));
  let carrier: string[] = [];
  probeGit(t, (args) => {
    for (const a of args) {
      if (a.endsWith(':' + taskRefName('demo-src'))) carrier = [...args];
    }
  });
  await publish(o, 'boundary');
  assert.ok(carrier.length > 0 && carrier[0]!.startsWith('--git-dir='), `carrier push argv = ${JSON.stringify(carrier)}, want a --git-dir temp repo`);
  const tmp = carrier[0]!.slice('--git-dir='.length);
  assert.ok(path.basename(tmp).startsWith('pf-carrier-') && !tmp.startsWith(o.capsuleDir), `temp repo ${tmp} must be a pf-carrier- dir outside the capsule`);
  assert.equal(exists(tmp), false, `the temp repo ${tmp} must be removed after the push`);
  const want = [
    '-c', 'credential.helper=', '-c', 'http.proxy=',
    '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always',
    'push', '--no-recurse-submodules', o.remoteURL, workHead + ':' + taskRefName('demo-src'),
  ];
  assert.equal(carrier.slice(1).join(' '), want.join(' '), `carrier push argv = ${JSON.stringify(carrier)}`);
  const got = bareRefSHA(o.remoteURL, taskRefName('demo-src'));
  assert.ok(got.ok && got.sha === workHead, `carrier = ${JSON.stringify(got.sha)} (${got.ok}), want ${JSON.stringify(workHead)}`);
});

// Control: over http:// with the credential, a clean task repo's carrier lands.
test('TestCarrierPushOverHTTPLands', { timeout: 120_000 }, async (t) => {
  const { o, hub, head } = await hostileCarrierEnv(t);
  assertCarrierLanded(await publishCarrier(o), hub, head);
});

// SECURITY: a credential.helper planted in the task repo's config never runs
// and the carrier lands.
test('TestCarrierIgnoresRepoCredentialHelper', { timeout: 120_000 }, async (t) => {
  const { o, repoDir, hub, head } = await hostileCarrierEnv(t);
  const marker = path.join(tempDir(t), 'helper-ran');
  mustRun('git', '-C', repoDir, 'config', 'credential.helper', '!f() { cat >> ' + marker + '; }; f');
  const kinds = await publishCarrier(o);
  if (exists(marker)) {
    const b = fs.readFileSync(marker, 'utf8');
    assert.fail(`the planted credential helper ran (secret seen: ${b.includes(o.secret)}): ${JSON.stringify(b)}`);
  }
  assertCarrierLanded(kinds, hub, head);
});

// SECURITY: url.<attacker>.insteadOf / pushInsteadOf planted in the task repo
// cannot redirect the credentialed push.
test('TestCarrierIgnoresRepoURLRewrite', { timeout: 180_000 }, async (t) => {
  for (const key of ['insteadOf', 'pushInsteadOf']) {
    await t.test(key, async (t) => {
      const { o, repoDir, hub, head } = await hostileCarrierEnv(t);
      const evil = await attackerServer(t);
      mustRun('git', '-C', repoDir, 'config', 'url.' + evil.url + '/x.git.' + key, o.remoteURL);
      const kinds = await publishCarrier(o);
      assert.deepEqual(evil.hits(), [], 'the attacker received requests');
      assertCarrierLanded(kinds, hub, head);
    });
  }
});

// SECURITY (BLOCK 1): a remote named like the carrier URL with a vcs helper
// would turn the push into running the helper with GIT_ASKPASS. It never runs.
test('TestCarrierIgnoresRemoteHelper', { timeout: 120_000 }, async (t) => {
  const { o, repoDir, hub, head } = await hostileCarrierEnv(t);
  const bin = tempDir(t);
  const marker = path.join(tempDir(t), 'helper-ran');
  const script = '#!/bin/sh\n{ echo ran; [ -n "$GIT_ASKPASS" ] && "$GIT_ASKPASS" Password; } >> ' + marker + '\nexit 1\n';
  fs.writeFileSync(path.join(bin, 'git-remote-evil'), script, { mode: 0o755 });
  setEnv(t, 'PATH', bin + path.delimiter + (process.env.PATH ?? ''));
  mustRun('git', '-C', repoDir, 'config', 'remote.' + o.remoteURL + '.url', o.remoteURL);
  mustRun('git', '-C', repoDir, 'config', 'remote.' + o.remoteURL + '.vcs', 'evil');
  // Control: a push from INSIDE the repo does run the planted helper.
  await runAsync({ ...process.env, GIT_TERMINAL_PROMPT: '0' }, 'git', '-C', repoDir, 'push', o.remoteURL, 'HEAD:refs/heads/ctl');
  assert.ok(exists(marker), 'control: the planted remote helper should run for an in-repo push');
  fs.rmSync(marker);

  const kinds = await publishCarrier(o);
  if (exists(marker)) {
    const b = fs.readFileSync(marker, 'utf8');
    assert.fail(`the planted remote helper ran (secret seen: ${b.includes(o.secret)}): ${JSON.stringify(b)}`);
  }
  assertCarrierLanded(kinds, hub, head);
});

// SECURITY (BLOCK 2): push.recurseSubmodules=on-demand / submodule.recurse
// plus a submodule whose origin is the attacker and a bumped gitlink: the
// carrier push never recurses.
test('TestCarrierIgnoresSubmoduleRecursion', { timeout: 120_000 }, async (t) => {
  const { o, repoDir, hub } = await hostileCarrierEnv(t);
  const evil = await attackerServer(t);
  const subOrigin = path.join(tempDir(t), 'sub');
  mustRun('git', 'init', '-q', '-b', 'main', subOrigin);
  mustRun('git', '-C', subOrigin, 'commit', '-q', '--allow-empty', '-m', 'sub init');
  mustRun('git', '-C', repoDir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subOrigin, 'sub');
  mustRun('git', '-C', repoDir, 'commit', '-q', '-m', 'add sub');
  const sub = path.join(repoDir, 'sub');
  mustRun('git', '-C', sub, 'commit', '-q', '--allow-empty', '-m', 'sub bump');
  mustRun('git', '-C', sub, 'remote', 'set-url', 'origin', evil.url + '/sub.git');
  mustRun('git', '-C', repoDir, 'add', 'sub');
  mustRun('git', '-C', repoDir, 'commit', '-q', '-m', 'bump sub');
  mustRun('git', '-C', repoDir, 'config', 'push.recurseSubmodules', 'on-demand');
  mustRun('git', '-C', repoDir, 'config', 'submodule.recurse', 'true');
  const head = mustRun('git', '-C', repoDir, 'rev-parse', 'HEAD').trim();

  const kinds = await publishCarrier(o);
  assert.deepEqual(evil.hits(), [], 'the attacker received requests');
  assertCarrierLanded(kinds, hub, head);
});

// SECURITY (confused deputy): a task repo whose .git is not its own real
// directory, or whose storage is reached through a symlink / commondir /
// http-alternates, is refused before any credential is prepared, as a
// carrier_push_failed.
test('TestCarrierRefusesForeignGitDir', { timeout: 300_000 }, async (t) => {
  const cases: Record<string, (t: TestContext, repoDir: string) => void> = {
    gitfile: (t, repoDir) => {
      const other = path.join(tempDir(t), 'other.git');
      fs.renameSync(path.join(repoDir, '.git'), other);
      fs.writeFileSync(path.join(repoDir, '.git'), 'gitdir: ' + other + '\n', { mode: 0o644 });
    },
    symlink: (t, repoDir) => {
      const other = path.join(tempDir(t), 'other.git');
      fs.renameSync(path.join(repoDir, '.git'), other);
      fs.symlinkSync(other, path.join(repoDir, '.git'));
    },
    missing: (_t, repoDir) => {
      fs.rmSync(path.join(repoDir, '.git'), { recursive: true, force: true });
    },
    commondir: (t, repoDir) => {
      // Another (valid) repository's storage: git would read its refs and objects through this repo's .git.
      const other = path.join(tempDir(t), 'other');
      mustRun('git', 'init', '-q', '-b', 'main', other);
      mustRun('git', '-C', other, 'commit', '-q', '--allow-empty', '-m', 'another work item');
      fs.writeFileSync(path.join(repoDir, '.git', 'commondir'), path.join(other, '.git') + '\n', { mode: 0o644 });
    },
    'http-alternates': (_t, repoDir) => {
      const info = path.join(repoDir, '.git', 'objects', 'info');
      fs.mkdirSync(info, { recursive: true, mode: 0o755 });
      fs.writeFileSync(path.join(info, 'http-alternates'), 'http://elsewhere/objects\n', { mode: 0o644 });
    },
    'symlinked-packed-refs': (t, repoDir) => {
      mustRun('git', '-C', repoDir, 'pack-refs', '--all');
      symlinkAway(t, path.join(repoDir, '.git', 'packed-refs'));
    },
    'symlinked-refs': (t, repoDir) => symlinkAway(t, path.join(repoDir, '.git', 'refs')),
    'symlinked-refs-heads': (t, repoDir) => symlinkAway(t, path.join(repoDir, '.git', 'refs', 'heads')),
    'symlinked-HEAD': (t, repoDir) => symlinkAway(t, path.join(repoDir, '.git', 'HEAD')),
    'symlinked-objects-pack': (t, repoDir) => {
      fs.mkdirSync(path.join(repoDir, '.git', 'objects', 'pack'), { recursive: true, mode: 0o755 });
      symlinkAway(t, path.join(repoDir, '.git', 'objects', 'pack'));
    },
    'symlinked-fanout': (t, repoDir) => {
      const objects = path.join(repoDir, '.git', 'objects');
      for (const name of fs.readdirSync(objects).sort()) {
        if (name.length === 2) {
          symlinkAway(t, path.join(objects, name));
          return;
        }
      }
      assert.fail('no loose-object fan-out dir to symlink');
    },
  };
  for (const [name, poison] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      setIdentity(t);
      const { o, base } = taskOpts(t, 'wi_task9');
      mkBare(o.remoteURL, false);
      await mkTaskCapsule(o);
      mkTaskRepoWithWork(o.capsuleDir, 'demo-src', path.join(base, 'origin'));
      poison(t, taskRepoDir(o, 'demo-src'));
      const kinds: string[] = [];
      const bodies: Record<string, unknown>[] = [];
      o.eventSink = (kind, b) => {
        kinds.push(kind);
        bodies.push(b);
      };
      await publish(o, 'boundary', 'a refused carrier must not fail the chain publish');
      assert.equal(bareRefSHA(o.remoteURL, taskRefName('demo-src')).ok, false, 'a refused carrier must not land');
      assert.deepEqual(kinds, [EventCarrierPushFailed], `want one ${EventCarrierPushFailed}`);
      const e = typeof bodies[0]!.error === 'string' ? bodies[0]!.error : '';
      assert.ok(e.includes('carrier push refused'), `event body = ${JSON.stringify(bodies[0])}`);
    });
  }
});

// A local objects/info/alternates reference is healed, not refused: the
// carrier lane repacks the repo, drops the alternates file and carries it.
test('TestCarrierSelfContainsLocalAlternates', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, base } = taskOpts(t, 'wi_task9b');
  mkBare(o.remoteURL, false);
  await mkTaskCapsule(o);
  const head = mkTaskRepoWithWork(o.capsuleDir, 'demo-src', path.join(base, 'origin'));
  const info = path.join(taskRepoDir(o, 'demo-src'), '.git', 'objects', 'info');
  fs.mkdirSync(info, { recursive: true, mode: 0o755 });
  fs.writeFileSync(path.join(info, 'alternates'), tempDir(t) + '\n', { mode: 0o644 });
  const kinds: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  o.eventSink = (kind, b) => {
    kinds.push(kind);
    bodies.push(b);
  };
  await publish(o, 'boundary');
  const got = bareRefSHA(o.remoteURL, taskRefName('demo-src'));
  assert.ok(
    got.ok && got.sha === head,
    `carrier on the hub = ${JSON.stringify(got.sha)} (${got.ok}), want the repo's work head ${JSON.stringify(head)} (events=${JSON.stringify(kinds)} bodies=${JSON.stringify(bodies)})`,
  );
  assert.deepEqual(kinds, [], `a healed carrier must raise nothing: ${JSON.stringify(bodies)}`);
  assert.equal(exists(path.join(info, 'alternates')), false, 'the healed repo still borrows objects');
});

// A heal must never leave the repo pointing at objects only the borrowed
// store has: a ref written after the repack (the carrierHealCut seam) fails
// the connectivity check, the alternates file is restored and the repo is
// refused.
test('TestCarrierRestoresAlternatesWhenHealFindsRepoIncomplete', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, base } = taskOpts(t, 'wi_task9c');
  mkBare(o.remoteURL, false);
  await mkTaskCapsule(o);
  const { repoDir, workspace } = mkBorrowedTaskRepo(o, base, 'demo-src');
  // A commit the task repo has never seen: only the borrowed store holds its
  // objects, and the repack runs before the ref to it is written.
  mustRun('git', '-C', workspace, 'commit', '-q', '--allow-empty', '-m', 'concurrent agent work');
  const raced = mustRun('git', '-C', workspace, 'rev-parse', 'HEAD').trim();
  const prev = seams.carrierHealCut;
  seams.carrierHealCut = (dir) => {
    const ref = path.join(dir, '.git', 'refs', 'heads', 'raced');
    fs.mkdirSync(path.dirname(ref), { recursive: true, mode: 0o755 });
    fs.writeFileSync(ref, raced + '\n', { mode: 0o644 });
  };
  t.after(() => {
    seams.carrierHealCut = prev;
  });

  const kinds: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  o.eventSink = (kind, b) => {
    kinds.push(kind);
    bodies.push(b);
  };
  await publish(o, 'boundary', 'a refused carrier must not fail the chain publish');
  assert.equal(bareRefSHA(o.remoteURL, taskRefName('demo-src')).ok, false, 'a repo that the heal would make incomplete must not be carried');
  assert.deepEqual(kinds, [EventCarrierPushFailed], `want one ${EventCarrierPushFailed}`);
  const e = typeof bodies[0]!.error === 'string' ? bodies[0]!.error : '';
  assert.ok(e.includes('borrows objects from another store'), `event body = ${JSON.stringify(bodies[0])}, want the original borrowed-store refusal`);
  // The borrow was put back (content intact, no aside leftover).
  const alt = path.join(repoDir, '.git', 'objects', 'info', 'alternates');
  let content = '';
  try {
    content = fs.readFileSync(alt, 'utf8');
  } catch (err) {
    assert.fail(`the alternates file was not restored: ${(err as Error).message}`);
  }
  assert.ok(content.includes(workspace), `the alternates file was not restored (content ${JSON.stringify(content)})`);
  assert.equal(exists(alt + carrierHealAside), false, 'the heal left its aside record behind');
  const fsck = run('git', '-C', repoDir, 'fsck', '--connectivity-only');
  assert.ok(fsck.ok, `the restored repo is not consistent: ${fsck.out}`);
});

// An interrupted heal leaves the alternates file renamed aside: the next
// publication puts the record back, heals and carries the repo.
test('TestCarrierHealsAfterInterruptedHeal', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, base } = taskOpts(t, 'wi_task9d');
  mkBare(o.remoteURL, false);
  await mkTaskCapsule(o);
  const { repoDir, head } = mkBorrowedTaskRepo(o, base, 'demo-src');
  const info = path.join(repoDir, '.git', 'objects', 'info');
  fs.renameSync(path.join(info, 'alternates'), path.join(info, 'alternates' + carrierHealAside));

  const kinds: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  o.eventSink = (kind, b) => {
    kinds.push(kind);
    bodies.push(b);
  };
  await publish(o, 'boundary');
  const got = bareRefSHA(o.remoteURL, taskRefName('demo-src'));
  assert.ok(
    got.ok && got.sha === head,
    `carrier on the hub = ${JSON.stringify(got.sha)} (${got.ok}), want the repo's work head ${JSON.stringify(head)} (events=${JSON.stringify(kinds)} bodies=${JSON.stringify(bodies)})`,
  );
  assert.deepEqual(kinds, [], `a healed carrier must raise nothing: ${JSON.stringify(bodies)}`);
  for (const name of ['alternates', 'alternates' + carrierHealAside]) {
    assert.equal(exists(path.join(info, name)), false, `the healed repo still has objects/info/${name}`);
  }
});

// The in-task-repo reads carry -c safe.directory=<repo> (#135).
test('TestCarrierChecksCarrySafeDirectory', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, base } = taskOpts(t, 'wi_task10');
  mkBare(o.remoteURL, false);
  await mkTaskCapsule(o);
  mkTaskRepoWithWork(o.capsuleDir, 'demo-src', path.join(base, 'origin'));
  const repos = fs.realpathSync(path.join(o.capsuleDir, DirRepos));
  const want = 'safe.directory=' + path.join(repos, 'demo-src');
  const revParse: string[][] = [];
  probeGit(t, (args) => {
    if (args.includes('rev-parse')) revParse.push([...args]);
  });
  await publish(o, 'boundary');
  let seen = 0;
  for (const args of revParse) {
    const line = args.join(' ');
    if (line.includes('--absolute-git-dir') || line.includes('HEAD^{commit}')) {
      seen++;
      assert.ok(line.includes(want), `in-repo read without ${want}: ${JSON.stringify(args)}`);
    }
  }
  assert.equal(seen, 2, `saw ${seen} carrier reads, want 2: ${JSON.stringify(revParse)}`);
});

// A hung hub cannot hold the per-WI lock forever: the carrier push is
// bounded (carrierPushTimeoutMs) and its git process group is killed.
// pushCarrier is module-private in TS: the push runs through its only
// caller, pushTaskRefsLocked, and the timed-out error is read from the
// carrier_push_failed body that wraps it.
test('TestCarrierPushTimesOut', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o, base } = taskOpts(t, 'wi_task11');
  mkBare(o.remoteURL, false);
  await mkTaskCapsule(o);
  mkTaskRepoWithWork(o.capsuleDir, 'demo-src', path.join(base, 'origin'));
  const addr = await hungListener(t);
  const prev = seams.carrierPushTimeoutMs;
  seams.carrierPushTimeoutMs = 2000;
  t.after(() => {
    seams.carrierPushTimeoutMs = prev;
  });
  const repos = fs.realpathSync(path.join(o.capsuleDir, DirRepos));
  const src = await carrierSourceT(o, repos, 'demo-src');
  assert.ok(src.reason === '' && src.sha !== '', `carrierSource = ${JSON.stringify(src.sha)}, ${JSON.stringify(src.reason)}`);
  o.remoteURL = 'http://' + addr + '/wi_task11.git';
  const bodies: Record<string, unknown>[] = [];
  o.eventSink = (_kind, b) => bodies.push(b);
  const start = Date.now();
  const r = await pushTaskRefsLocked(o, true);
  const errs = bodies.map((b) => (typeof b.error === 'string' ? b.error : ''));
  assert.ok(
    r.failed.includes('demo-src') && errs.length === 1 && errs[0]!.includes('timed out'),
    `pushCarrier against a hung hub = failed ${JSON.stringify(r.failed)} events ${JSON.stringify(errs)}, want a timeout`,
  );
  const d = Date.now() - start;
  assert.ok(d <= 20_000, `the timed-out push took ${d}ms`);
});

// Startup sweep: pf-carrier-* leftovers next to the git-dirs go, nothing else does.
test('TestSweepCarrierTemps', { timeout: 10_000 }, async (t) => {
  const root = tempDir(t);
  for (const d of ['pf-carrier-123', 'pf-carrier-abc/objects', 'wi_x.git', 'askpass']) {
    fs.mkdirSync(path.join(root, d), { recursive: true, mode: 0o700 });
  }
  await sweepCarrierTemps(root);
  const left = fs.readdirSync(root).sort();
  assert.equal(left.join(','), 'askpass,wi_x.git', `left after the sweep: ${JSON.stringify(left)}`);
  await sweepCarrierTemps(path.join(root, 'absent')); // an absent root must be a no-op
});

// repo review 2026-10-16 B-8: the claim lane's carrier fetch dies with its
// signal (a stop or a shutdown during the claim), not after the 10-minute
// chain timeout.
test('TestFetchTaskRefHonoursContext', { timeout: 30_000 }, async (t) => {
  const addr = await hungListener(t);
  const dir = tempDir(t);
  const init = spawnSync('git', ['init', '-q', dir], { encoding: 'utf8' });
  assert.equal(init.status, 0, `git init: ${init.stdout}${init.stderr}`);
  const o: Opts = { workItemID: 'wi_ctx', capsuleDir: '', gitDir: '', remoteURL: 'http://' + addr + '/wi_ctx.git', username: 'wi_ctx', secret: 's' };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 300);
  t.after(() => clearTimeout(timer));
  const t0 = Date.now();
  let ferr: unknown = null;
  try {
    await fetchTaskRef(ac.signal, o, dir, 'app');
  } catch (err) {
    ferr = err;
  }
  assert.ok(ferr, 'a cancelled fetch against a silent remote must fail');
  const d = Date.now() - t0;
  assert.ok(d <= 15_000, `the cancelled fetch took ${d}ms`);
});

// isCredentialRefused must match a REAL push the git face refused for its
// credential (an HTTP 401), and not a push that failed otherwise.
test('TestIsCredentialRefusedOnRealGitOutput', { timeout: 60_000 }, async (t) => {
  setIdentity(t);
  const { o } = testOpts(t, 'wi_cred');
  mkBare(o.remoteURL, true);
  await mkCapsule(o);
  writeDirty(o, 'a.txt', 'a\n');
  const refused: Opts = { ...o, remoteURL: (await attackerServer(t)).url };
  const r1 = await commitPush(null, refused, 'refused');
  assert.ok(r1.err && isCredentialRefused(r1.err), `a 401 push: err=${r1.err?.message}, want a credential refusal`);
  const dead: Opts = { ...o, remoteURL: path.join(tempDir(t), 'nowhere.git') };
  const r2 = await commitPush(null, dead, 'dead');
  assert.ok(r2.err && !isCredentialRefused(r2.err), `a push to a missing remote: err=${r2.err?.message}, want a failure that is no credential refusal`);
});
