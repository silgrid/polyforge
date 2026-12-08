// deploy.ts — a declared environment deployed by this station: the declaration read at the commit from this host's
// bare copy of the project's repositories (<data-dir>/envs/cache/<project>/<repo>.git), the commit checked out in a
// throw-away worktree, then deploy and, when declared, health run in order under /bin/sh, each in its own process
// group and killed whole past its timeout.
//
// The secrecy boundary: a credential's value is read from the host's file and put into the environment of those
// processes only — never into an argv, the station's log, the run's log file, an answer or the AIHub. The processes
// inherit the capability checks' allowlist plus the declared variables and credentials, never a step or task token or an
// AIHub key. Their output is kept redacted: every credential value, then every secret shape, masked before it is
// written or answered. The work item's evidence (attrs env_deploy) carries no address, value or log path.
//
// By hand (deployEnv) only a personal environment deploys. A step's deploy (deployForStep) deploys its own work item's
// commits: a personal environment as by hand, a shared one under the project's AIHub lease of kind env — one run at a
// time across every host — with its e2e and then its teardown. A production one deploys only through the release.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ERROR_CODES, GoRawJSON, go, marshal, type api } from '@polyforge/pf-core/contract';
import { PfError, asPfError, errorText } from '@polyforge/pf-core/errors';
import { mask } from '@polyforge/pf-core/secretpat';
import { writeAsync } from '@polyforge/pf-core/atomicfile';
import { checkEnvDecl, EnvDeclDir, envNameOf, type EnvDecl, type EnvStep } from '@polyforge/pf-core/workflow';
import { command, env as gitEnv } from '@polyforge/pf-engine/taskrepo';
import { CheckEnvAllowlist } from '../cells/capabilities.ts';
import { checkTarget, readHostValues } from './hostconfig.ts';
import {
  ResultFailed, ResultOK, ResultRunning, ResultTimeout, RunMarkerVar, envsRoot, readRecord, runDir, writeRecord, writeRecordSync,
  type DeployRecord,
} from './state.ts';

/** The attrs key of a work item's deploy evidence, and how many entries it keeps (the newest last). */
export const EnvDeployAttr = 'env_deploy';
export const EnvDeployKeep = 20;
export const EnvGitTimeoutMs = 300_000;
/** The output a run keeps (its tail), and the tail an answer carries. */
export const MaxRunOutputBytes = 4 << 20;
export const LogTailChars = 4000;
/** A teardown declares no timeout of its own. */
export const TeardownTimeoutMs = 10 * 60_000;

/** The AIHub calls a deploy makes (the Cell's machine-signed client). */
export interface EnvsHub {
  getProject(idOrName: string): Promise<Buffer | null>;
  getWorkItem(idOrSlug: string): Promise<api.WorkItem>;
  writeAttrs(id: string, req: api.AttrsWriteRequest): Promise<api.WorkItem>;
  /** a shared environment's lease (absent: no shared deploy here) */
  acquireLease?(kind: string, req: api.LeaseAcquire): Promise<api.LeaseGrant>;
  renewLease?(kind: string, req: api.LeaseAcquire): Promise<api.LeaseGrant>;
  releaseLease?(kind: string, req: api.LeaseAcquire): Promise<api.LeaseGrant>;
}

/** The AIHub lease kind a shared environment's run holds, and how often it is renewed (its TTL is 300 s). */
export const EnvLeaseKind = 'env';
export const EnvLeaseRenewMs = 60_000;

/** What the environments read from their Cell and Host. */
export interface EnvsContext {
  dataDir: string;
  configDir: string;
  hub: EnvsHub;
  /** the projects the Cell maps */
  projects(): string[];
  machineID(): string;
  /** the station's environment: a deploy inherits only the allowlist of it */
  env: Readonly<Record<string, string | undefined>>;
  log(line: string): void;
  now(): Date;
}

interface RepoCopy {
  name: string;
  dir: string;
  branch: string;
  head: string;
}

async function git(dir: string, ...args: string[]): Promise<string> {
  const r = await command(AbortSignal.timeout(EnvGitTimeoutMs), gitEnv(null), dir, ...args).run();
  if (r.err) {
    const msg = r.stderr.trim();
    throw new Error(`git ${args[0] ?? ''}: ${msg !== '' ? msg : r.err.message}`, { cause: r.err });
  }
  return r.stdout;
}

const safeRepo = (name: string): boolean => /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name) && !name.endsWith('.git');

/** The project an operator names, else the Cell's only one. */
export function projectOf(c: EnvsContext, named: string): string {
  if (named !== '') return named;
  const ps = c.projects();
  if (ps.length === 1) return ps[0]!;
  throw new PfError(ERROR_CODES.ErrDaemonBadInput, ps.length === 0 ? 'this host maps no project: name one with --project' : `this host maps several projects (${ps.join(', ')}): name one with --project`);
}

/** The project's repositories, each fetched into this host's bare copy (every branch). */
async function syncRepos(c: EnvsContext, project: string): Promise<RepoCopy[]> {
  const raw = await c.hub.getProject(project);
  if (raw === null) throw new PfError(ERROR_CODES.ErrDaemonNotFound, `no project ${JSON.stringify(project)} at the AIHub`);
  const repos = ((JSON.parse(raw.toString('utf8')) as { repos?: api.ProjectRepo[] | null }).repos ?? []).filter((x) => safeRepo(x.name) && x.url !== '');
  const cache = join(envsRoot(c.dataDir), 'cache', project);
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const out: RepoCopy[] = [];
  for (const repo of repos) {
    const dir = join(cache, repo.name + '.git');
    try {
      if (!existsSync(join(dir, 'HEAD'))) await git(cache, 'init', '--quiet', '--bare', '--template=', dir);
      const sym = await git(dir, 'ls-remote', '--symref', '--', repo.url, 'HEAD');
      const branch = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(sym)?.[1] ?? '';
      await git(dir, 'fetch', '--quiet', '--no-tags', '--force', '--prune', '--', repo.url, '+refs/heads/*:refs/remotes/origin/*');
      const head = branch === '' ? '' : (await git(dir, 'rev-parse', `refs/remotes/origin/${branch}`)).trim();
      out.push({ name: repo.name, dir, branch, head });
    } catch (err) {
      c.log(`daemon: env (${project}): ${repo.name} is not read: ${errorText(err)}`);
    }
  }
  return out;
}

async function resolveCommit(r: RepoCopy, commit: string): Promise<string> {
  if (commit === '') return r.head;
  for (const rev of [commit, `refs/remotes/origin/${commit}`]) {
    if (rev.startsWith('-')) continue;
    const sha = await git(r.dir, 'rev-parse', '--verify', '--quiet', `${rev}^{commit}`).then((s) => s.trim(), () => '');
    if (sha !== '') return sha;
  }
  return '';
}

/** One declaration as a repository carries it at a commit. */
export interface FoundDecl {
  repo: RepoCopy;
  commit: string;
  decl: EnvDecl | undefined;
  problems: string[];
  warnings: string[];
}

/**
 * The declaration of env at commit ('' = each repository's default branch), or per repository at commits[name] where
 * that names one; exactly one repository may declare it.
 */
export async function findDecl(c: EnvsContext, project: string, env: string, commit: string, commits?: Readonly<Record<string, string>>): Promise<FoundDecl> {
  const found: FoundDecl[] = [];
  for (const r of await syncRepos(c, project)) {
    const sha = await resolveCommit(r, commits !== undefined && Object.hasOwn(commits, r.name) ? commits[r.name]! : commit);
    if (sha === '') continue;
    const text = await git(r.dir, 'show', `${sha}:${EnvDeclDir}/${env}.json`).catch(() => null);
    if (text === null) continue;
    const got = checkEnvDecl(text);
    found.push({ repo: r, commit: sha, decl: got.decl, problems: got.problems, warnings: got.warnings });
  }
  const where = commits !== undefined ? "at the work item's commits" : commit === '' ? 'on its default branch' : `at ${commit}`;
  if (found.length === 0) throw new PfError(ERROR_CODES.ErrDaemonNotFound, `env ${env}: no repository of ${project} declares it ${where} (${EnvDeclDir}/${env}.json)`);
  if (found.length > 1) throw new PfError(ERROR_CODES.ErrDaemonConflict, `env ${env}: declared by several repositories of ${project} (${found.map((f) => f.repo.name).join(', ')}): keep one`);
  return found[0]!;
}

/** One environment of the list. */
export interface EnvRow {
  name: string;
  repo: string;
  kind: string;
  problems: string[];
  warnings: string[];
  vars: { name: string; purpose: string; set: boolean }[];
  credentials: { name: string; purpose: string; set: boolean }[];
  last: DeployRecord | null;
}

async function rowOf(c: EnvsContext, project: string, name: string, f: FoundDecl): Promise<EnvRow> {
  const row: EnvRow = { name, repo: f.repo.name, kind: f.decl?.kind ?? '', problems: f.problems, warnings: f.warnings, vars: [], credentials: [], last: await readRecord(c.dataDir, project, name) };
  if (f.decl === undefined) return row;
  let vars: Record<string, string> = {};
  let creds: Record<string, string> = {};
  try {
    vars = await readHostValues(c.configDir, project, name, 'vars');
    creds = await readHostValues(c.configDir, project, name, 'credentials');
  } catch (err) {
    row.problems = [...row.problems, errorText(err)];
  }
  row.vars = f.decl.vars.map((v) => ({ ...v, set: Object.hasOwn(vars, v.name) }));
  row.credentials = f.decl.credentials.map((v) => ({ ...v, set: Object.hasOwn(creds, v.name) }));
  return row;
}

/** Every environment the project's repositories declare on their default branches. */
export async function listEnvs(c: EnvsContext, project: string): Promise<EnvRow[]> {
  checkTarget(project, 'x');
  const rows: EnvRow[] = [];
  for (const r of await syncRepos(c, project)) {
    if (r.head === '') continue;
    const names = (await git(r.dir, 'ls-tree', '--name-only', r.head, `${EnvDeclDir}/`).catch(() => '')).split('\n').map((l) => l.trim().split('/').pop() ?? '').filter((n) => n !== '');
    for (const file of names) {
      const n = envNameOf(file);
      if ('problem' in n) continue;
      const text = await git(r.dir, 'show', `${r.head}:${EnvDeclDir}/${file}`).catch(() => '');
      const got = checkEnvDecl(text);
      rows.push(await rowOf(c, project, n.name, { repo: r, commit: r.head, decl: got.decl, problems: got.problems, warnings: got.warnings }));
    }
  }
  return rows.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** One environment in detail. */
export async function showEnv(c: EnvsContext, project: string, env: string): Promise<EnvRow & { deploy: string; health: string }> {
  checkTarget(project, env);
  const f = await findDecl(c, project, env, '');
  return { ...(await rowOf(c, project, env, f)), deploy: f.decl?.deploy.run ?? '', health: f.decl?.health?.run ?? '' };
}

/** text with every credential value (and each line of a multi-line one) masked, then every secret shape. */
export function redact(text: string, secrets: readonly string[]): string {
  const parts = new Set<string>();
  for (const s of secrets) {
    if (s.length >= 4) parts.add(s);
    for (const line of s.split(/\r?\n/)) if (line.trim().length >= 4) parts.add(line.trim());
  }
  // the longest first: a value that contains another is masked whole
  for (const p of [...parts].sort((a, b) => b.length - a.length)) text = text.split(p).join('[masked credential]');
  return mask(text);
}

/** One step's outcome. */
interface StepRun {
  code: number | null;
  timedOut: boolean;
}

/** Output kept across a run's steps: its tail, at most MaxRunOutputBytes. */
class Output {
  #chunks: Buffer[] = [];
  #bytes = 0;
  add(c: Buffer): void {
    this.#chunks.push(c);
    this.#bytes += c.length;
    while (this.#bytes > MaxRunOutputBytes && this.#chunks.length > 1) this.#bytes -= this.#chunks.shift()!.length;
  }
  text(): string {
    return Buffer.concat(this.#chunks).toString('utf8');
  }
}

function runStep(cmd: string, cwd: string, env: Record<string, string>, timeoutMs: number, out: Output, started: (pgid: number) => void): Promise<StepRun> {
  return new Promise((resolve) => {
    const p = spawn('/bin/sh', ['-c', cmd], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    if (p.pid !== undefined) started(p.pid);
    let timedOut = false;
    const kill = (): void => {
      try {
        if (p.pid !== undefined) process.kill(-p.pid, 'SIGKILL');
      } catch {
        // the group already ended
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    p.stdout.on('data', (c: Buffer) => out.add(c));
    p.stderr.on('data', (c: Buffer) => out.add(c));
    p.on('error', (e) => {
      clearTimeout(timer);
      out.add(Buffer.from(`${e.message}\n`));
      resolve({ code: 127, timedOut: false });
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      kill();
      resolve({ code: timedOut ? null : code, timedOut });
    });
  });
}

/** What one deploy is asked. */
export interface DeployRequest {
  project: string;
  env: string;
  commit: string;
  wi: string;
}

/** A deploy's answer: its record, the redacted tail of its output and the evidence line. */
export interface DeployAnswer {
  record: DeployRecord;
  log_tail: string;
  evidence: string;
}

/** The names a deploy lacks on this host, as one refusal ('' when none). */
export function missingText(env: string, decl: EnvDecl, vars: Record<string, string>, creds: Record<string, string>): string {
  const mc = decl.credentials.map((v) => v.name).filter((n) => !Object.hasOwn(creds, n));
  const mv = decl.vars.map((v) => v.name).filter((n) => !Object.hasOwn(vars, n));
  const parts: string[] = [];
  if (mc.length > 0) parts.push(`missing credential ${mc.join(', ')} (set with pf ops envs credential set ${env} <NAME>, the value on stdin)`);
  if (mv.length > 0) parts.push(`missing variable ${mv.join(', ')} (set with pf ops envs set ${env} <NAME>=<value>)`);
  return parts.length === 0 ? '' : `env ${env}: ${parts.join('; ')}`;
}

/** The deploys running on this host, by project/env: the in-process half of an environment's lock. */
const inflight = new Set<string>();

/** deployEnv: one deploy, answered when it ended (a refusal throws a PfError before anything ran). */
export async function deployEnv(c: EnvsContext, req: DeployRequest): Promise<DeployAnswer> {
  let project = req.project;
  let wi = '';
  if (req.wi !== '') {
    const it = await c.hub.getWorkItem(req.wi);
    if (project !== '' && project !== it.project) throw new PfError(ERROR_CODES.ErrDaemonBadInput, `${req.wi} belongs to ${it.project}, not ${project}`);
    project = it.project;
    wi = it.id;
  }
  project = projectOf(c, project);
  checkTarget(project, req.env);
  const key = `${project}/${req.env}`;
  if (inflight.has(key)) throw new PfError(ERROR_CODES.ErrDaemonConflict, `env ${req.env} (${project}) is being deployed on this host already`);
  inflight.add(key);
  try {
    const f = await findDecl(c, project, req.env, req.commit);
    if (f.decl === undefined) throw new PfError(ERROR_CODES.ErrDaemonConflict, `env ${req.env}: the declaration in ${f.repo.name} at ${f.commit.slice(0, 12)} is refused: ${f.problems.join('; ')}`);
    const decl = f.decl;
    if (decl.kind !== 'personal') {
      throw new PfError(ERROR_CODES.ErrDaemonConflict, `env ${req.env} is ${decl.kind}: only a personal environment deploys by hand (${decl.kind === 'shared' ? 'a shared one is deployed one batch at a time by its lane' : 'production deploys only through the release'})`);
    }
    const vars = await readHostValues(c.configDir, project, req.env, 'vars');
    const creds = await readHostValues(c.configDir, project, req.env, 'credentials');
    const missing = missingText(req.env, decl, vars, creds);
    if (missing !== '') throw new PfError(ERROR_CODES.ErrDaemonConflict, missing);
    return await run(c, project, req.env, f, decl, vars, creds, wi);
  } finally {
    inflight.delete(key);
  }
}

/** What a step's deploy is asked: its own work item and that work item's commit per repository. */
export interface StepDeployRequest {
  wi: string;
  env: string;
  /** repository name -> commit (a repository not named deploys its default branch's head) */
  commits: Readonly<Record<string, string>>;
}

/**
 * A step's deploy answer: the outcome and the redacted tail, never a value, an address or a host path. result is a
 * run's (ok, failed, timeout), or skipped (this host lacks the environment's values) or busy (another run holds the
 * shared environment's lease; detail names the holder).
 */
export interface StepDeployAnswer {
  env: string;
  kind: string;
  repo: string;
  commit: string;
  result: string;
  step: string;
  exit: number | null;
  detail: string;
  log_tail: string;
  evidence: string;
}

export const ResultSkipped = 'skipped';
export const ResultBusy = 'busy';

function leaseExtra(err: unknown, key: string): string {
  const pe = asPfError(err);
  if (pe === null || pe.extra === undefined) return '';
  try {
    const v = (JSON.parse(pe.extra.text) as Record<string, unknown>)[key];
    return typeof v === 'string' ? v : '';
  } catch {
    return '';
  }
}

/** deployForStep: one deploy a step asked for its own work item (a refusal throws a PfError before anything ran). */
export async function deployForStep(c: EnvsContext, req: StepDeployRequest): Promise<StepDeployAnswer> {
  const it = await c.hub.getWorkItem(req.wi);
  const project = it.project;
  checkTarget(project, req.env);
  const key = `${project}/${req.env}`;
  if (inflight.has(key)) throw new PfError(ERROR_CODES.ErrDaemonConflict, `env ${req.env} (${project}) is being deployed on this host already`);
  inflight.add(key);
  try {
    const f = await findDecl(c, project, req.env, '', req.commits);
    const base = { env: req.env, kind: f.decl?.kind ?? '', repo: f.repo.name, commit: f.commit, step: '', exit: null, log_tail: '', evidence: '' };
    if (f.decl === undefined) throw new PfError(ERROR_CODES.ErrDaemonConflict, `env ${req.env}: the declaration in ${f.repo.name} at ${f.commit.slice(0, 12)} is refused: ${f.problems.join('; ')}`);
    const decl = f.decl;
    if (decl.kind === 'production') throw new PfError(ERROR_CODES.ErrDaemonConflict, `env ${req.env} is production: it deploys only through the release, never from a step`);
    const vars = await readHostValues(c.configDir, project, req.env, 'vars');
    const creds = await readHostValues(c.configDir, project, req.env, 'credentials');
    const missing = missingText(req.env, decl, vars, creds);
    // a host without the environment's values skips it: the deploy is evidence, and another host may hold them
    if (missing !== '') return { ...base, result: ResultSkipped, detail: `env ${req.env} is not configured on this host (machine ${c.machineID()}), skipped: ${missing.slice(`env ${req.env}: `.length)}` };
    let lease: { release(): Promise<void> } | null = null;
    if (decl.kind === 'shared') {
      const got = await takeEnvLease(c, project, req.env);
      if ('busy' in got) return { ...base, result: ResultBusy, detail: got.busy };
      lease = got;
    }
    try {
      const ans = await run(c, project, req.env, f, decl, vars, creds, it.id);
      const r = ans.record;
      return { ...base, result: r.result, step: r.step, exit: r.exit, detail: r.detail, log_tail: ans.log_tail, evidence: ans.evidence };
    } finally {
      await lease?.release();
    }
  } finally {
    inflight.delete(key);
  }
}

/** The shared environment's lease for one run, renewed until released; busy names the holder. */
async function takeEnvLease(c: EnvsContext, project: string, env: string): Promise<{ release(): Promise<void> } | { busy: string }> {
  const hub = c.hub;
  if (hub.acquireLease === undefined || hub.renewLease === undefined || hub.releaseLease === undefined) {
    throw new PfError(ERROR_CODES.ErrDaemonInternal, `env ${env} is shared: this station holds no AIHub lease client to deploy it one run at a time`);
  }
  const rid = 'env_' + randomBytes(8).toString('hex');
  const req = { key: env, request_id: rid, work_item: '', project } as api.LeaseAcquire;
  let token: string;
  try {
    token = (await hub.acquireLease(EnvLeaseKind, req)).token ?? '';
  } catch (err) {
    if (leaseExtra(err, 'reason') === 'LEASE_HELD') return { busy: `env ${env} (${project}) is held by machine ${leaseExtra(err, 'machine_id') || '?'} until ${leaseExtra(err, 'expires_at') || '?'}` };
    throw new PfError(ERROR_CODES.ErrDaemonConflict, `env ${env} is shared and its lease (kind ${EnvLeaseKind}) could not be taken: ${errorText(err)}`);
  }
  const held = { ...req, token } as api.LeaseAcquire;
  const renew = setInterval(() => {
    void hub.renewLease!(EnvLeaseKind, held).catch((err: unknown) => c.log(`daemon: env ${project}/${env}: lease renewal failed: ${errorText(err)}`));
  }, EnvLeaseRenewMs);
  return {
    release: async () => {
      clearInterval(renew);
      await hub.releaseLease!(EnvLeaseKind, held).catch((err: unknown) => c.log(`daemon: env ${project}/${env}: lease release failed (it lapses by itself): ${errorText(err)}`));
    },
  };
}

async function run(c: EnvsContext, project: string, env: string, f: FoundDecl, decl: EnvDecl, vars: Record<string, string>, creds: Record<string, string>, wi: string): Promise<DeployAnswer> {
  const id = 'env_' + randomBytes(8).toString('hex');
  const stamp = c.now().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const logPath = join(envsRoot(c.dataDir), 'logs', `${project}.${env}`, `${stamp}-${id}.log`);
  const rec: DeployRecord = {
    run: id, project, env, kind: decl.kind, repo: f.repo.name, commit: f.commit, wi, result: ResultRunning, step: '', exit: null,
    detail: '', started_at: c.now().toISOString(), ended_at: '', log: logPath, pgid: 0,
  };
  const tree = runDir(c.dataDir, id);
  await mkdir(join(envsRoot(c.dataDir), 'run'), { recursive: true, mode: 0o700 });
  writeRecordSync(c.dataDir, rec);
  const out = new Output();
  const secrets = Object.values(creds);
  let teardown = '';
  const childEnv: Record<string, string> = {};
  try {
    await git(f.repo.dir, 'worktree', 'add', '--quiet', '--detach', '--force', tree, f.commit);
    for (const k of CheckEnvAllowlist) if (c.env[k] !== undefined) childEnv[k] = c.env[k]!;
    for (const v of decl.vars) childEnv[v.name] = vars[v.name]!;
    for (const v of decl.credentials) childEnv[v.name] = creds[v.name]!;
    Object.assign(childEnv, { PF_ENV: env, PF_ENV_KIND: decl.kind, PF_ENV_PROJECT: project, PF_ENV_COMMIT: f.commit, [RunMarkerVar]: id });
    const steps: [string, EnvStep][] = [['deploy', decl.deploy], ...(decl.health ? [['health', decl.health] as [string, EnvStep]] : [])];
    if (decl.kind === 'shared' && decl.e2e) steps.push(['e2e', decl.e2e]);
    teardown = decl.kind === 'shared' && decl.teardown ? decl.teardown.run : '';
    for (const [name, s] of steps) {
      rec.step = name;
      out.add(Buffer.from(`== ${name}\n`));
      const r = await runStep(s.run, tree, childEnv, s.timeout_minutes * 60_000, out, (pgid) => {
        rec.pgid = pgid;
        writeRecordSync(c.dataDir, rec);
      });
      rec.pgid = 0;
      rec.exit = r.code;
      if (r.timedOut) {
        rec.result = ResultTimeout;
        rec.detail = `${name} ran past its ${s.timeout_minutes} minute(s) and was killed`;
        break;
      }
      if (r.code !== 0) {
        rec.result = ResultFailed;
        rec.detail = `${name} exited ${r.code}`;
        break;
      }
    }
    if (rec.result === ResultRunning) {
      rec.result = ResultOK;
      rec.detail = steps.map(([n]) => n).join(' and ') + ' passed';
    }
    // a shared environment is torn down whatever its run came to, so the next batch starts from nothing; the
    // teardown's own failure is noted, never the run's result
    if (teardown !== '') {
      const ended = { step: rec.step, exit: rec.exit };
      rec.step = 'teardown';
      out.add(Buffer.from('== teardown\n'));
      const r = await runStep(teardown, tree, childEnv, TeardownTimeoutMs, out, (pgid) => {
        rec.pgid = pgid;
        writeRecordSync(c.dataDir, rec);
      });
      rec.pgid = 0;
      Object.assign(rec, ended);
      if (r.timedOut || r.code !== 0) rec.detail += `; teardown ${r.timedOut ? `ran past ${TeardownTimeoutMs / 60_000} minutes and was killed` : `exited ${r.code}`}`;
    }
  } catch (err) {
    rec.result = ResultFailed;
    rec.detail = redact(errorText(err), secrets);
  } finally {
    await git(f.repo.dir, 'worktree', 'remove', '--force', tree).catch(() => rm(tree, { recursive: true, force: true }).then(() => git(f.repo.dir, 'worktree', 'prune')).catch(() => {}));
  }
  rec.ended_at = c.now().toISOString();
  const text = redact(out.text(), secrets);
  await mkdir(dirname(logPath), { recursive: true, mode: 0o700 })
    .then(() => writeAsync(logPath, Buffer.from(text), 0o600))
    .catch((err: unknown) => c.log(`daemon: env ${project}/${env}: the run's log was not written: ${errorText(err)}`));
  await writeRecord(c.dataDir, rec);
  const evidence = wi === '' ? '' : await recordEvidence(c, wi, rec);
  return { record: rec, log_tail: text.length > LogTailChars ? text.slice(-LogTailChars) : text, evidence };
}

/** Appends the run to the work item's env_deploy (compare-and-swap, a few tries); answers what happened, for the operator. */
async function recordEvidence(c: EnvsContext, wi: string, rec: DeployRecord): Promise<string> {
  const entry = { env: rec.env, kind: rec.kind, commit: rec.commit, result: rec.result, at: rec.ended_at, machine: c.machineID() };
  for (let tries = 0; tries < 3; tries++) {
    try {
      const it = await c.hub.getWorkItem(wi);
      const had = (it.attrs as Record<string, unknown> | null | undefined)?.[EnvDeployAttr];
      const list = Array.isArray(had) ? [...had, entry].slice(-EnvDeployKeep) : [entry];
      await c.hub.writeAttrs(wi, {
        key: EnvDeployAttr,
        value: new GoRawJSON(marshal(go.any, list)),
        if: { [EnvDeployAttr]: new GoRawJSON(marshal(go.any, had ?? null)) },
      });
      return `recorded on ${it.slug || wi} (attrs ${EnvDeployAttr})`;
    } catch (err) {
      const pe = asPfError(err);
      if (pe?.code === ERROR_CODES.ErrCoreConflict && tries < 2) continue;
      return `not recorded on ${wi}: ${errorText(err)}`;
    }
  }
  return `not recorded on ${wi}`;
}
