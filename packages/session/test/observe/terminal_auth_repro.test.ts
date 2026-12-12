// terminal_auth_repro.test.ts — Go: internal/polyforge/observe/terminal_auth_repro_test.go (polyforge#286 dev.29
// D3d): the form-① reproduction (the pi#126 incident): a job's TERMINAL snapshot push was refused by the aihub git
// push-proxy as an authentication failure with the job's own UNCHANGED credential — the five pushes before it all
// succeeded, only the terminal one failed, recorded GIT-500 "Authentication failed for http://…/git/<wi>.git/".
//
// The cause: the close sent its SessionEnd to aihub while the observe monitor was still alive, so the monitor's flush
// of the terminal execution.json version could run only after the session was dead server-side; the git face then
// refuses the unchanged credential (GIT-401, git's "Authentication failed").
//
// The fix (runtime Config.ReleaseMonitor → Observe.release) makes every close stop the monitor and wait for it to
// exit — its in-flight push drained, queued ones dropped — BEFORE its seal push and SessionEnd. This test plays
// exactly that enforced ordering: stop the monitor and wait for its exit, THEN SessionEnd, THEN the terminal version
// lands on disk. Expected: the terminal boundary produces no credential-authentication push failure for the job's own
// credential.
//
// TS: the aihub push-proxy is Go-only (not in the TS port), so a session-gated git http-backend stand-in plays it.
// Go drives the REAL aihub push-proxy (internal/aihub/core's session model + internal/aihub/git's HandleGit over
// git http-backend, on httptest). The stand-in keeps the same observable git face: /git/<wi>.git served by git
// http-backend over a real bare repo, basic
// auth (user = the work item, password = the session secret) accepted only while the work item's session is live,
// and a 401 with WWW-Authenticate once SessionEnd cleared it — what git reports as "Authentication failed". It omits
// the hub's pre-receive chain hook (size limits), which this test does not exercise. The commit+push (commitPush) and
// the monitor are the real ones.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as capsule from '../../../execution/src/capsule/index.ts';
import { decode, marshal, type protocol } from '../../../contract/index.ts';
import { commitPush, type Opts } from '../../../execution/src/gitops/index.ts';
import { Link, Queue } from '../../src/supervise/index.ts';
import { EvPublished, EvPushFailed, newEventLog } from '../../src/observe/events.ts';
import { Monitor, RTStarted, phaseBetween } from '../../src/observe/monitor.ts';
import { FakeHandle, SEC, T, bodyOf, eventsOf, sleep, soon, testCfg } from './fake.ts';

// TS: Go's TestMain (testenv.Main) isolates the package's git config; this file isolates its own process the same way.
// (a scratch global config holding only a test identity, no system file — the capsule's commit reads it)
{
  const home = mkdtempSync(join(tmpdir(), 'd3d-observe-gitcfg-'));
  writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = pf-test\n\temail = pf-test@invalid\n', { mode: 0o600 });
  process.env.GIT_CONFIG_GLOBAL = join(home, '.gitconfig');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.on('exit', () => rmSync(home, { recursive: true, force: true }));
}

/** exec.Command(args...).CombinedOutput(). */
function run(args: string[], cwd?: string): { out: string; ok: boolean } {
  const r = spawnSync(args[0]!, args.slice(1), { cwd, encoding: 'utf8' });
  return { out: (r.stdout ?? '') + (r.stderr ?? ''), ok: r.status === 0 };
}

/** Go: wiRepoSegment — "<wi_id>.git". */
const wiRepoSegment = /^wi_[A-Za-z0-9_-]+\.git$/;

/** Go: pushProxy — one git push-proxy over real bare repos (see the TS note at the top). */
class PushProxy {
  /** Go: aihubgit.Manager.Root */
  readonly root: string;
  url = '';
  /** wi → the live session's secret (Go: the core session row; SessionEnd clears it) */
  readonly #live = new Map<string, string>();

  constructor(root: string) {
    this.root = root;
  }

  /** Go: Manager.RepoDir. */
  repoDir(wiID: string): string {
    return join(this.root, wiID + '.git');
  }

  /** Go: claim — creates + claims one work item and answers its id and the session secret, with the bare repo installed. */
  claim(): { wiID: string; secret: string } {
    const wiID = 'wi_' + randomBytes(6).toString('hex');
    const secret = 'git-session-secret-' + wiID;
    this.#live.set(wiID, secret);
    // Go: Manager.EnsureBare (repo.go:92) — the bare repo and its configuration (the chain hook is not laid: see top)
    const dir = this.repoDir(wiID);
    for (const args of [
      ['git', 'init', '--bare', dir],
      ['git', '--git-dir', dir, 'config', 'receive.advertisePushOptions', 'true'],
      ['git', '--git-dir', dir, 'config', 'receive.shallowUpdate', 'true'],
      ['git', '--git-dir', dir, 'symbolic-ref', 'HEAD', 'refs/heads/main'],
    ]) {
      const r = run(args);
      assert.ok(r.ok, `ensure bare (${args.join(' ')}): ${r.out}`);
    }
    return { wiID, secret };
  }

  /** Go: endSession — the close's SessionEnd on the hub: it clears the session row (M2). */
  endSession(wiID: string, secret: string): void {
    assert.equal(this.#live.get(wiID), secret, 'session end: not the live session');
    this.#live.delete(wiID);
  }

  /** Go: chainExecVersion — the execution.json version the bare repo carries on its main chain (-1 when none). */
  chainExecVersion(wiID: string): number {
    const r = spawnSync('git', ['--git-dir', this.repoDir(wiID), 'show', 'refs/heads/main:runtime-state/execution.json'], { encoding: 'utf8' });
    if (r.status !== 0) return -1;
    try {
      return Number(decode(capsule.Execution, r.stdout).version ?? 0);
    } catch {
      return -1;
    }
  }

  /** Go: HandleGit (proxy.go:33) — the /git/ prefix. */
  handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = req.url ?? '/';
    const q = url.indexOf('?');
    const path = q >= 0 ? url.slice(0, q) : url;
    const rest = path.replace(/^\/git\//, '').replace(/^\//, '');
    const segment = rest.includes('/') ? rest.slice(0, rest.indexOf('/')) : rest;
    const refuse = (status: number, code: string, detail: string, auth = false): void => {
      req.resume();
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (auth) headers['WWW-Authenticate'] = 'Basic realm="polyforge"';
      res.writeHead(status, headers);
      res.end(JSON.stringify({ code, detail }));
    };
    if (!wiRepoSegment.test(segment)) return refuse(404, 'GIT-404', `unknown git path ${JSON.stringify(path)}`);
    const wiID = segment.slice(0, -'.git'.length);
    // Basic auth against the session: the password is the session secret, and only the work item's live session passes.
    const hdr = req.headers.authorization ?? '';
    if (!hdr.toLowerCase().startsWith('basic ')) return refuse(401, 'GIT-401', 'git access requires a session-scoped credential', true);
    const dec = Buffer.from(hdr.slice('basic '.length), 'base64').toString('utf8');
    const i = dec.indexOf(':');
    const user = i >= 0 ? dec.slice(0, i) : '';
    const secret = i >= 0 ? dec.slice(i + 1) : '';
    const live = this.#live.get(wiID);
    if (user !== wiID || live === undefined || secret !== live) return refuse(401, 'GIT-401', 'no live session holds this credential', true);
    // CGI environment (git http-backend contract)
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      GIT_PROJECT_ROOT: this.root,
      GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: '/' + rest,
      REQUEST_METHOD: req.method ?? 'GET',
      QUERY_STRING: q >= 0 ? url.slice(q + 1) : '',
      REMOTE_USER: wiID,
      REMOTE_ADDR: '127.0.0.1',
      CONTENT_TYPE: req.headers['content-type'] ?? '',
    };
    const cl = req.headers['content-length'];
    if (cl !== undefined) env.CONTENT_LENGTH = cl;
    const gp = req.headers['git-protocol'];
    if (typeof gp === 'string' && gp !== '') env.GIT_PROTOCOL = gp;
    const ce = req.headers['content-encoding'];
    if (typeof ce === 'string' && ce !== '') env.HTTP_CONTENT_ENCODING = ce;
    const cmd = spawn('git', ['http-backend'], { cwd: this.root, env, stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    cmd.stdout.on('data', (c: Buffer) => chunks.push(c));
    cmd.stdin.on('error', () => {});
    req.pipe(cmd.stdin);
    cmd.on('error', () => refuse(500, 'GIT-500', 'start http-backend failed'));
    cmd.on('close', (code) => {
      if (code !== 0) return refuse(500, 'GIT-500', 'http-backend failed');
      const out = Buffer.concat(chunks);
      let head = out;
      let body = Buffer.alloc(0);
      let k = out.indexOf('\r\n\r\n');
      if (k >= 0) {
        head = out.subarray(0, k);
        body = out.subarray(k + 4);
      } else if ((k = out.indexOf('\n\n')) >= 0) {
        head = out.subarray(0, k);
        body = out.subarray(k + 2);
      }
      let status = 200;
      for (const raw of head.toString('utf8').split('\n')) {
        const line = raw.trim();
        if (line === '') continue;
        if (line.startsWith('Status:')) {
          const s = Number.parseInt(line.slice('Status:'.length).trim(), 10);
          if (!Number.isNaN(s)) status = s;
          continue;
        }
        const c = line.indexOf(':');
        if (c >= 0) res.appendHeader(line.slice(0, c).trim(), line.slice(c + 1).trim());
      }
      res.writeHead(status);
      res.end(body);
    });
  }
}

type Cleanup = (fn: () => void | Promise<void>) => void;

// TS: node:test runs t.after hooks in registration order; this stack restores Go's LIFO t.Cleanup order.
/** Go: t.Cleanup — the hooks run last-registered first; one t.after hook unwinds the stack. */
function cleanupStack(t: TestContext): Cleanup {
  const fns: (() => void | Promise<void>)[] = [];
  t.after(async () => {
    while (fns.length > 0) await fns.pop()!();
  });
  return (fn) => fns.push(fn);
}

/** Go: newPushProxy — builds the proxy and its backing store (skips without git/bash). */
async function newPushProxy(t: TestContext, cleanup: Cleanup, dataDir: string): Promise<PushProxy | null> {
  for (const bin of ['git', 'bash']) {
    if (spawnSync(bin, ['--version'], { encoding: 'utf8' }).status !== 0) {
      t.skip(`${bin} not found`);
      return null;
    }
  }
  const p = new PushProxy(join(dataDir, 'git'));
  mkdirSync(p.root, { recursive: true });
  const srv = http.createServer((req, res) => p.handle(req, res));
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve());
  });
  p.url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  cleanup(
    () =>
      new Promise<void>((resolve) => {
        srv.closeAllConnections();
        srv.close(() => resolve());
      }),
  );
  return p;
}

/** Go: publishedVersion (terminal_boundary_repro_test.go) — a published event names version v. */
async function publishedVersion(m: Monitor, v: number): Promise<boolean> {
  return (await eventsOf(m, EvPublished)).some((e) => bodyOf(e)?.version === v);
}

/** The raw body bytes of an event (Go: string(e.Body)). */
function bodyText(e: protocol.EventEntry): string {
  return (e.body as { text?: string } | undefined)?.text ?? '';
}

/** Go: pushFailedAuthRefusals — the push_failed event bodies whose error carries the git face's authentication refusal. */
async function pushFailedAuthRefusals(m: Monitor): Promise<string[]> {
  const out: string[] = [];
  for (const e of await eventsOf(m, EvPushFailed)) {
    const err = bodyOf(e)?.error;
    if (typeof err === 'string' && err.includes('Authentication failed')) out.push(bodyText(e));
  }
  return out;
}

/** Go: testEventsDump (terminal_boundary_repro_test.go). */
async function testEventsDump(m: Monitor): Promise<string> {
  return (await m.log.sinceAfter(m.wi.workItem, 0)).map((e) => e.kind + ' ' + bodyText(e)).join('\n');
}

/** Resolves when p settles, or reports false after ms (Go: select with time.After). */
async function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const r = await Promise.race([p.then(() => true), new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), ms)))]);
  clearTimeout(timer);
  return r;
}

// TestTerminalFlushAfterSessionEndIsNotAnAuthFailure pins the incident under the close's enforced ordering: the
// monitor is released (stopped, exited) before SessionEnd clears the session server-side, so the terminal-carrying
// execution version that lands afterwards must not end as a credential-authentication push failure of the job's own,
// unchanged credential.
test('TestTerminalFlushAfterSessionEndIsNotAnAuthFailure', T, async (t) => {
  const cleanup = cleanupStack(t);
  // Go: t.TempDir() for the hub's store and the capsule (removed after everything else)
  const root = mkdtempSync(join(tmpdir(), 'd3d-observe-'));
  cleanup(() => rmSync(root, { recursive: true, force: true }));
  const p = await newPushProxy(t, cleanup, join(root, 'hub'));
  if (p === null) return;
  const { wiID, secret } = p.claim();
  const remote = p.url + '/git/' + wiID + '.git';

  // --- the capsule: a real git worktree + external git-dir, the real commit+push lane against the proxy ---
  const dir = join(root, 'work');
  const capsuleDir = join(dir, 'capsule');
  const gitDir = join(dir, 'git', wiID + '.git');
  for (const d of [dirname(gitDir), join(capsuleDir, 'runtime-state')]) mkdirSync(d, { recursive: true });
  let r = run(['git', 'init', '--initial-branch=main', '--separate-git-dir=' + gitDir, capsuleDir]);
  assert.ok(r.ok, `git init: ${r.out}`);
  writeFileSync(join(capsuleDir, 'seed.txt'), 'seed\n');
  r = run(['git', 'commit', '--allow-empty', '-m', 'init'], capsuleDir);
  assert.ok(r.ok, `initial commit: ${r.out}`);
  const git: Opts = { workItemID: wiID, capsuleDir, gitDir, remoteURL: remote, username: wiID, secret };

  // --- the monitor: the real push, real backoff ---
  const log = await newEventLog(dir);
  const cfg = testCfg();
  cfg.push = commitPush;
  cfg.pushBoundMs = 30 * SEC;
  // A coarser retry cadence than the unit default: the terminal flush fails fast and the test only needs its first
  // result — a tighter cadence only multiplies real git processes at teardown.
  cfg.pushRetryBackoffMs = 100;
  cfg.pushBackoffMaxMs = 400;
  const h = new FakeHandle('att_1');
  const m = new Monitor({ workItem: wiID, capsuleDir, git }, cfg, log, new Queue<protocol.OBMsg>(), new Link(wiID));
  m.attach({ msg: { kind: RTStarted, work_item: wiID, spawn_n: 1 }, handle: h });
  m.phase = phaseBetween;
  m.phaseSince = m.now();
  await m.announceStart();
  const runDone = m.run();
  // Stop the monitor and let its last in-flight push drain before the events log closes and the directories are
  // removed.
  cleanup(async () => {
    m.requestStop();
    await runDone;
    log.close();
  });

  const writeExecVersion = (version: number, status: string): void => {
    const blob = marshal(capsule.Execution, {
      capsule_id: 'cap_' + wiID,
      work_item_id: wiID,
      current_step: 'review',
      workflow_status: status,
      steps: { review: { status: capsule.StepInProgress } },
      updated_at: new Date().toISOString(),
      version,
    });
    const path = join(capsuleDir, 'runtime-state', 'execution.json');
    writeFileSync(path + '.tmp', blob);
    renameSync(path + '.tmp', path);
  };

  // --- mid-run: the versions before the terminal one publish with the SAME credential (the incident's v23–v27 all
  // succeeded) ---
  writeExecVersion(1, capsule.WorkflowStatusRunning);
  m.link.fact({ kind: 'exec_committed', version: 1, step: 'review' });
  await soon(15 * SEC, 'the first mid-run version published', () => publishedVersion(m, 1));
  writeExecVersion(2, capsule.WorkflowStatusRunning);
  m.link.fact({ kind: 'exec_committed', version: 2, step: 'review' });
  await soon(15 * SEC, 'the second mid-run version published', () => publishedVersion(m, 2));
  let v = p.chainExecVersion(wiID);
  assert.equal(v, 2, `the proxy's chain carries version ${v}, want 2 — the mid-run publishes did not land`);

  // --- terminal: the close releases the monitor first — stopped and exited, its in-flight push drained
  // (Observe.release) — and only then sends SessionEnd ---
  m.requestStop();
  assert.ok(await settlesWithin(runDone, cfg.pushBoundMs + 10 * SEC), 'the released monitor never exited');
  p.endSession(wiID, secret);

  // The terminal-carrying version lands after the session ended (the driver's last write; the close's seal push is
  // its carrier). The released monitor must not flush it with the dead credential.
  writeExecVersion(3, capsule.WorkflowStatusCompleted);
  m.link.fact({ kind: 'exec_committed', version: 3, step: 'review' });

  // --- the claimed end state, asserted literally ---
  // Several of the monitor's push-retry periods: a monitor still alive would have flushed (and failed) by now.
  await sleep(4 * cfg.pushRetryBackoffMs);
  const auth = await pushFailedAuthRefusals(m);
  assert.equal(
    auth.length,
    0,
    'SYMPTOM ( form ①, pi#126): the terminal snapshot push was refused as an authentication failure with the ' +
      `job's own unchanged credential and recorded as a GIT-500 push_failed: ${auth.join('\n')}\n(events dump:\n${await testEventsDump(m)})`,
  );
  v = p.chainExecVersion(wiID);
  assert.equal(v, 2, `the proxy's chain carries version ${v}, want 2 — the mid-run publishes stand`);
});
