// Shared fixtures of the gitops tests (polyforge#286 dev.29 D3b), ported from
// internal/polyforge/gitops/{main,gitops,gitops_taskref}_test.go and
// internal/testenv: every test file imports this first, which isolates the
// process the way testenv.Main does (a scratch HOME whose global git config
// holds only the test identity, no system config, the XDG dirs and TMPDIR
// moved, the ambient PF_* daemon facts dropped). Nothing here reads the
// machine's git configuration or credentials; every remote is a local bare
// repo (a path or file://).
//
// Test code may run git synchronously (spawnSync); the code under test never
// does.

import type { TestContext } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { GitignoreContent, DirRepos } from '@polyforge/pf-core/capsule';
import { lock, type Opts } from '../../src/gitops/index.ts';

export const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));

// --- testenv.Main ---

const realHome = process.env.HOME ?? os.homedir();
const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-test-home-'));
const isolatedTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf'));
{
  const gitGlobal = path.join(isolatedHome, '.gitconfig');
  fs.writeFileSync(gitGlobal, '[user]\n\tname = pf-test\n\temail = pf-test@invalid\n', { mode: 0o600 });
  process.env.GIT_CONFIG_GLOBAL = gitGlobal;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  if (!process.env.GOCACHE) process.env.GOCACHE = path.join(process.env.XDG_CACHE_HOME || path.join(realHome, '.cache'), 'go-build');
  if (!process.env.GOPATH) process.env.GOPATH = path.join(realHome, 'go');
  const runtimeDir = path.join(isolatedHome, 'run');
  fs.mkdirSync(runtimeDir, { mode: 0o700 });
  Object.assign(process.env, {
    HOME: isolatedHome,
    XDG_CONFIG_HOME: path.join(isolatedHome, '.config'),
    XDG_DATA_HOME: path.join(isolatedHome, '.local', 'share'),
    XDG_STATE_HOME: path.join(isolatedHome, '.local', 'state'),
    XDG_CACHE_HOME: path.join(isolatedHome, '.cache'),
    XDG_RUNTIME_DIR: runtimeDir,
    POLYFORGE_DATA_DIR: path.join(isolatedHome, '.local', 'share', 'polyforge'),
    TMPDIR: isolatedTmp,
  });
  for (const k of ['PF_DAEMON_SOCKET', 'PF_WI_ID', 'PF_DAEMON_ID', 'POLYFORGE_MACHINE_ID', 'GOTMPDIR', 'PF_CELL', 'PF_CELL_SERVER', 'PF_DEPLOY_ENV', 'PF_CELL_TARGETS', 'PF_CAPSULE']) {
    delete process.env[k];
  }
  process.on('exit', () => {
    fs.rmSync(isolatedHome, { recursive: true, force: true });
    fs.rmSync(isolatedTmp, { recursive: true, force: true });
  });
}

/**
 * cleanup is t.Cleanup: fn runs after the test, the last registered first
 * (node:test runs t.after hooks in registration order; Go's Cleanup is LIFO,
 * which a variable set twice in one test needs to end at its original value).
 */
const cleanups = new WeakMap<TestContext, (() => void)[]>();
export function cleanup(t: TestContext, fn: () => void): void {
  let stack = cleanups.get(t);
  if (!stack) {
    const s: (() => void)[] = [];
    cleanups.set(t, s);
    stack = s;
    t.after(() => {
      while (s.length > 0) s.pop()!();
    });
  }
  stack.push(fn);
}

/** setEnv is t.Setenv: sets k for the test and restores it after. */
export function setEnv(t: TestContext, k: string, v: string): void {
  const had = Object.hasOwn(process.env, k);
  const old = process.env[k];
  process.env[k] = v;
  cleanup(t, () => {
    if (had) process.env[k] = old;
    else delete process.env[k];
  });
}

/** unsetEnv drops k for the test and restores it after. */
export function unsetEnv(t: TestContext, k: string): void {
  const had = Object.hasOwn(process.env, k);
  const old = process.env[k];
  delete process.env[k];
  cleanup(t, () => {
    if (had) process.env[k] = old;
  });
}

/** tempDir is t.TempDir: a fresh directory removed after the test. */
export function tempDir(t: TestContext): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gitops-test-'));
  cleanup(t, () => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

/** setIdentity: the commit identity, no system config, a scratch HOME. */
export function setIdentity(t: TestContext): void {
  for (const [k, v] of [
    ['GIT_AUTHOR_NAME', 'pf-test'],
    ['GIT_AUTHOR_EMAIL', 'pf-test@invalid'],
    ['GIT_COMMITTER_NAME', 'pf-test'],
    ['GIT_COMMITTER_EMAIL', 'pf-test@invalid'],
  ] as const) {
    setEnv(t, k, v);
  }
  // keep the machine's credential helpers out of the http tests
  setEnv(t, 'GIT_CONFIG_NOSYSTEM', '1');
  setEnv(t, 'HOME', tempDir(t));
}

// --- running commands ---

/** run is exec.Command(args...).CombinedOutput(): the combined output and whether it exited 0. */
export function run(...args: string[]): { out: string; ok: boolean } {
  const r = spawnSync(args[0]!, args.slice(1), { encoding: 'utf8', maxBuffer: 1 << 30 });
  return { out: (r.stdout ?? '') + (r.stderr ?? ''), ok: r.status === 0 };
}

/** runIn is run with a working directory and extra environment. */
export function runIn(cwd: string, env: Record<string, string>, ...args: string[]): { out: string; ok: boolean } {
  const r = spawnSync(args[0]!, args.slice(1), { cwd, env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 1 << 30 });
  return { out: (r.stdout ?? '') + (r.stderr ?? ''), ok: r.status === 0 };
}

/** mustRun fails the test when the command fails; answers its combined output. */
export function mustRun(...args: string[]): string {
  const r = run(...args);
  if (!r.ok) throw new Error(`${JSON.stringify(args)}: ${r.out}`);
  return r.out;
}

/** git answers a git command's stdout (stderr apart), failing the test on a non-zero exit. */
export function gitOut(...args: string[]): string {
  const r = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

// --- fixtures ---

/** testOpts: a capsule, an external git-dir and a hub bare path under a fresh base; answers the bare path. */
export function testOpts(t: TestContext, wi: string): { o: Opts; bare: string; base: string } {
  const base = tempDir(t);
  const o: Opts = {
    workItemID: wi,
    capsuleDir: path.join(base, 'capsules', wi),
    gitDir: path.join(base, 'git', wi + '.git'),
    remoteURL: path.join(base, 'hub', wi + '.git'),
    username: wi,
    secret: 'push-secret',
  };
  fs.mkdirSync(o.capsuleDir, { recursive: true, mode: 0o755 });
  return { o, bare: o.remoteURL, base };
}

/** taskOpts is testOpts answering the base dir (a task-repo origin goes next to the capsule and the hub bare). */
export function taskOpts(t: TestContext, wi: string): { o: Opts; base: string } {
  const { o, base } = testOpts(t, wi);
  return { o, base };
}

/** testBare is the aihub-side bare repo of a test, with what its pre-receive hook recorded. */
export class TestBare {
  readonly dir: string;
  readonly optsFile: string;
  constructor(dir: string) {
    this.dir = dir;
    this.optsFile = path.join(dir, 'push-options.log');
  }
  pushesSeen(): string[] {
    let raw: string;
    try {
      raw = fs.readFileSync(this.optsFile, 'utf8');
    } catch {
      return [];
    }
    return raw.trim().split('\n').filter((l) => l !== '');
  }
  /** commits counts the bare repo's main commits. */
  commits(): number {
    return Number(gitOut('--git-dir', this.dir, 'rev-list', '--count', 'main').trim());
  }
  hasMain(): boolean {
    const r = run('git', '--git-dir', this.dir, 'rev-parse', '--verify', 'refs/heads/main');
    return r.ok && r.out.trim() !== '';
  }
}

/** mkBare creates the hub bare repo (push options advertised, shallow updates taken) and optionally the recording hook. */
export function mkBare(dir: string, hook: boolean): TestBare {
  mustRun('git', 'init', '--bare', dir);
  mustRun('git', '--git-dir', dir, 'config', 'receive.advertisePushOptions', 'true');
  // Production hubs take the shallow carrier push (EnsureBare)
  mustRun('git', '--git-dir', dir, 'config', 'receive.shallowUpdate', 'true');
  const b = new TestBare(dir);
  if (hook) writeTestHook(b);
  return b;
}

/** writeTestHook installs a pre-receive hook that records every push's options. */
export function writeTestHook(b: TestBare): void {
  const script = `#!/bin/sh\necho "$GIT_PUSH_OPTION_COUNT|$GIT_PUSH_OPTION_0" >> ${JSON.stringify(b.optsFile)}\nexit 0\n`;
  const p = path.join(b.dir, 'hooks', 'pre-receive');
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o755 });
  fs.writeFileSync(p, script, { mode: 0o755 });
}

/**
 * initLocal initializes a capsule worktree without a remote (a test fixture
 * only): an external git-dir behind a one-line .git pointer, working branch
 * main. Takes the per-WI lock like the production verbs.
 */
export async function initLocal(o: Opts): Promise<void> {
  const release = await lock(o.workItemID);
  try {
    fs.mkdirSync(o.capsuleDir, { recursive: true, mode: 0o755 });
    fs.mkdirSync(path.dirname(o.gitDir), { recursive: true, mode: 0o755 });
    const r = run('git', 'init', '--initial-branch=main', '--separate-git-dir=' + o.gitDir, o.capsuleDir);
    if (!r.ok) throw new Error(`git init: ${r.out.trim()}`);
  } finally {
    release();
  }
}

export function isPointerFile(capsuleDir: string): boolean {
  try {
    return fs.statSync(path.join(capsuleDir, '.git')).isFile();
  } catch {
    return false;
  }
}

/** mkCapsule builds an initialized, externalized capsule worktree. */
export async function mkCapsule(o: Opts): Promise<void> {
  await initLocal(o);
  if (!isPointerFile(o.capsuleDir)) throw new Error('capsule .git must be a pointer file after externalization');
}

/** mkTaskCapsule is mkCapsule plus the capsule's own .gitignore (what materialize writes). */
export async function mkTaskCapsule(o: Opts): Promise<void> {
  await mkCapsule(o);
  fs.writeFileSync(path.join(o.capsuleDir, '.gitignore'), GitignoreContent, { mode: 0o644 });
}

export function writeDirty(o: Opts, name: string, body: string): void {
  fs.writeFileSync(path.join(o.capsuleDir, name), body, { mode: 0o644 });
}

/**
 * mkTaskRepoWithWork lays a task-repo origin (one init commit), clones it
 * under the capsule's repos/<name> and makes one local unpushed commit on
 * top. Answers the work head SHA.
 */
export function mkTaskRepoWithWork(capsuleDir: string, name: string, originDir: string): string {
  const origin = path.join(originDir, name);
  mustRun('git', 'init', '-q', '-b', 'main', origin);
  fs.writeFileSync(path.join(origin, 'hello.txt'), 'hello\n', { mode: 0o644 });
  mustRun('git', '-C', origin, 'add', '-A');
  mustRun('git', '-C', origin, 'commit', '-q', '-m', 'init');
  const repoDir = path.join(capsuleDir, DirRepos, name);
  mustRun('git', 'clone', '-q', origin, repoDir);
  fs.writeFileSync(path.join(repoDir, 'work.txt'), 'agent work\n', { mode: 0o644 });
  mustRun('git', '-C', repoDir, 'add', '-A');
  mustRun('git', '-C', repoDir, 'commit', '-q', '-m', 'repo work');
  return mustRun('git', '-C', repoDir, 'rev-parse', 'HEAD').trim();
}

/** bareRefSHA answers ref's SHA in the bare repo and whether it exists. */
export function bareRefSHA(bare: string, ref: string): { sha: string; ok: boolean } {
  const r = run('git', '--git-dir', bare, 'rev-parse', '--verify', '--quiet', ref);
  if (!r.ok) return { sha: '', ok: false };
  return { sha: r.out.trim(), ok: true };
}

/** captureEvents binds an event sink to o and answers the recorded events. */
export function captureEvents(o: Opts): () => { kind: string; body: Record<string, unknown> }[] {
  const evs: { kind: string; body: Record<string, unknown> }[] = [];
  o.eventSink = (kind, body) => evs.push({ kind, body });
  return () => evs;
}

// --- the Go side (conformance/go/d3bgitxval) ---

export const goOnPath = spawnSync('go', ['version'], { encoding: 'utf8' }).status === 0;

let goBin: string | null = null;

/** goTool builds conformance/go/d3bgitxval once per process (GOWORK=off) and answers the binary. */
export function goTool(): string {
  if (goBin) return goBin;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd3bgitxval-'));
  const bin = path.join(dir, 'd3bgitxval');
  const b = spawnSync('go', ['build', '-o', bin, './conformance/go/d3bgitxval'], {
    cwd: repoRoot,
    env: { ...process.env, GOWORK: 'off' },
    encoding: 'utf8',
  });
  if (b.status !== 0) throw new Error(`go build d3bgitxval: ${b.stderr}`);
  process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
  goBin = bin;
  return bin;
}

/** GoOpts is gitops.Opts on the d3bgitxval wire. */
export interface GoOpts {
  wi: string;
  capsule: string;
  gitdir: string;
  remote: string;
  user: string;
  secret: string;
}

export function goOpts(o: Opts): GoOpts {
  return { wi: o.workItemID, capsule: o.capsuleDir, gitdir: o.gitDir, remote: o.remoteURL, user: o.username, secret: o.secret };
}

export interface GoResult {
  sha?: string;
  pushed?: boolean;
  dir?: string;
  ok?: boolean;
  want?: string[];
  failed?: string[];
  removed?: string[];
  err?: string;
  events?: { kind: string; body: Record<string, unknown> }[];
}

/** runGo runs one d3bgitxval request (the ops in order, one process) and answers its results. */
export function runGo(ops: Record<string, unknown>[]): GoResult[] {
  const r = spawnSync(goTool(), [], { input: JSON.stringify({ ops }), encoding: 'utf8', maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`d3bgitxval: exit ${r.status}: ${r.stderr}`);
  return (JSON.parse(r.stdout) as { results: GoResult[] }).results;
}

/**
 * mkHub lays the WI's hub bare repo through aihub's own git Manager (the
 * production pre-receive hook); answers its dir. limits overrides the
 * Manager's MaxBlobBytes / MaxTaskBlobBytes (the Go tests' mgr.Max…).
 */
export function mkHub(data: string, wi: string, limits: { maxBlob?: number; maxTaskBlob?: number } = {}): string {
  const [r] = runGo([{ op: 'mkhub', data, opts: { wi }, max_blob: limits.maxBlob ?? 0, max_task_blob: limits.maxTaskBlob ?? 0 }]);
  if (!r || r.err || !r.dir) throw new Error(`mkhub: ${r?.err}`);
  return r.dir;
}
