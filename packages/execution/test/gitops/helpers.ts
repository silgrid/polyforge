import type { TestContext } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { GitignoreContent, DirRepos, MaxBlobBytes, MaxTaskBlobBytes } from '../../src/gitops/layout.ts';
import { lock, type Opts } from '../../src/gitops/env.ts';

export const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));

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
  for (const k of ['PF_DAEMON_SOCKET', 'PF_WI_ID', 'PF_DAEMON_ID', 'POLYFORGE_MACHINE_ID', 'GOTMPDIR', 'PF_CAPSULE']) {
    delete process.env[k];
  }
  process.on('exit', () => {
    fs.rmSync(isolatedHome, { recursive: true, force: true });
    fs.rmSync(isolatedTmp, { recursive: true, force: true });
  });
}

/** Last registered first: node:test runs its after hooks in registration order, and a variable set twice must end at its original value. */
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

export function setEnv(t: TestContext, k: string, v: string): void {
  const had = Object.hasOwn(process.env, k);
  const old = process.env[k];
  process.env[k] = v;
  cleanup(t, () => {
    if (had) process.env[k] = old;
    else delete process.env[k];
  });
}

export function unsetEnv(t: TestContext, k: string): void {
  const had = Object.hasOwn(process.env, k);
  const old = process.env[k];
  delete process.env[k];
  cleanup(t, () => {
    if (had) process.env[k] = old;
  });
}

export function tempDir(t: TestContext): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gitops-test-'));
  cleanup(t, () => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

export function setIdentity(t: TestContext): void {
  for (const [k, v] of [
    ['GIT_AUTHOR_NAME', 'pf-test'],
    ['GIT_AUTHOR_EMAIL', 'pf-test@invalid'],
    ['GIT_COMMITTER_NAME', 'pf-test'],
    ['GIT_COMMITTER_EMAIL', 'pf-test@invalid'],
  ] as const) {
    setEnv(t, k, v);
  }
  setEnv(t, 'GIT_CONFIG_NOSYSTEM', '1');
  setEnv(t, 'HOME', tempDir(t));
}

export function run(...args: string[]): { out: string; ok: boolean } {
  const r = spawnSync(args[0]!, args.slice(1), { encoding: 'utf8', maxBuffer: 1 << 30 });
  return { out: (r.stdout ?? '') + (r.stderr ?? ''), ok: r.status === 0 };
}

export function runIn(cwd: string, env: Record<string, string>, ...args: string[]): { out: string; ok: boolean } {
  const r = spawnSync(args[0]!, args.slice(1), { cwd, env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 1 << 30 });
  return { out: (r.stdout ?? '') + (r.stderr ?? ''), ok: r.status === 0 };
}

export function mustRun(...args: string[]): string {
  const r = run(...args);
  if (!r.ok) throw new Error(`${JSON.stringify(args)}: ${r.out}`);
  return r.out;
}

export function gitOut(...args: string[]): string {
  const r = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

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

export function taskOpts(t: TestContext, wi: string): { o: Opts; base: string } {
  const { o, base } = testOpts(t, wi);
  return { o, base };
}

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
  commits(): number {
    return Number(gitOut('--git-dir', this.dir, 'rev-list', '--count', 'main').trim());
  }
  hasMain(): boolean {
    const r = run('git', '--git-dir', this.dir, 'rev-parse', '--verify', 'refs/heads/main');
    return r.ok && r.out.trim() !== '';
  }
}

export function mkBare(dir: string, hook: boolean): TestBare {
  mustRun('git', 'init', '--bare', dir);
  mustRun('git', '--git-dir', dir, 'config', 'receive.advertisePushOptions', 'true');
  mustRun('git', '--git-dir', dir, 'config', 'receive.shallowUpdate', 'true');
  const b = new TestBare(dir);
  if (hook) writeTestHook(b);
  return b;
}

export function writeTestHook(b: TestBare): void {
  const script = `#!/bin/sh\necho "$GIT_PUSH_OPTION_COUNT|$GIT_PUSH_OPTION_0" >> ${JSON.stringify(b.optsFile)}\nexit 0\n`;
  const p = path.join(b.dir, 'hooks', 'pre-receive');
  fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o755 });
  fs.writeFileSync(p, script, { mode: 0o755 });
}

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

export async function mkCapsule(o: Opts): Promise<void> {
  await initLocal(o);
  if (!isPointerFile(o.capsuleDir)) throw new Error('capsule .git must be a pointer file after externalization');
}

export async function mkTaskCapsule(o: Opts): Promise<void> {
  await mkCapsule(o);
  fs.writeFileSync(path.join(o.capsuleDir, '.gitignore'), GitignoreContent, { mode: 0o644 });
}

export function writeDirty(o: Opts, name: string, body: string): void {
  fs.writeFileSync(path.join(o.capsuleDir, name), body, { mode: 0o644 });
}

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

export function bareRefSHA(bare: string, ref: string): { sha: string; ok: boolean } {
  const r = run('git', '--git-dir', bare, 'rev-parse', '--verify', '--quiet', ref);
  if (!r.ok) return { sha: '', ok: false };
  return { sha: r.out.trim(), ok: true };
}

export function captureEvents(o: Opts): () => { kind: string; body: Record<string, unknown> }[] {
  const evs: { kind: string; body: Record<string, unknown> }[] = [];
  o.eventSink = (kind, body) => evs.push({ kind, body });
  return () => evs;
}

const preReceiveTemplate = fs.readFileSync(
  new URL('../../../../internal/aihub/git/pre-receive.tmpl', import.meta.url),
  'utf8',
);

export function renderPreReceiveHook(maxBlob = MaxBlobBytes, maxTaskBlob = MaxTaskBlobBytes): string {
  return preReceiveTemplate
    .replaceAll('{{MAXBLOB}}', String(maxBlob))
    .replaceAll('{{MAXTASKBLOB}}', String(maxTaskBlob));
}

export function mkHub(data: string, wi: string, limits: { maxBlob?: number; maxTaskBlob?: number } = {}): string {
  const dir = path.join(data, 'git', wi + '.git');
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o750 });
  mustRun('git', 'init', '--bare', dir);
  mustRun('git', '--git-dir', dir, 'config', 'core.hooksPath', 'hooks');
  mustRun('git', '--git-dir', dir, 'config', 'receive.shallowUpdate', 'true');
  mustRun('git', '--git-dir', dir, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  const hookPath = path.join(dir, 'hooks', 'pre-receive');
  fs.mkdirSync(path.dirname(hookPath), { recursive: true, mode: 0o750 });
  const maxBlob = limits.maxBlob || MaxBlobBytes;
  const maxTaskBlob = limits.maxTaskBlob || MaxTaskBlobBytes;
  fs.writeFileSync(hookPath, renderPreReceiveHook(maxBlob, maxTaskBlob), { mode: 0o755 });
  fs.chmodSync(hookPath, 0o755);
  return dir;
}
