import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeSync } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm, statfs, truncate, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { hostname } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { HttpError, json, readJson } from './http.ts';
import type { Data } from './http.ts';
import { checkSpace, directoryAt, enabledWorkspace, exportKit, importDir, importDirName, kitFile, landPackage, packagePath, readRecord } from './import-v02-upload.ts';
import type { ImportV02Deps } from './import-v02-upload.ts';
import { judge, runSamehost, selfContainerId, stopCommand } from './migration-samehost.ts';
import type { SamehostPlan } from './migration-samehost.ts';
import { installKeyScript as installScript, removeKeyScript as removeScript } from './migration-scripts.ts';
import { defaultTools, inPlace, keyArgs, keygen, keyscan, lastLine, parsePeek, parseProbe, peekScript, probeCommand, q, readManifest,
  runKey, runPassword, shaScript, sidecarSha, sshFailure, streamTo, tarFirstFile } from './migration-ssh.ts';
import type { ManifestSummary, Outcome, Place, Probe, SshFailure, SshTools, Target } from './migration-ssh.ts';
import { readSmallFile, writeFileAtomic } from './state-file.ts';
import type { RouteHandler } from './workspace-index.ts';
import { errorText } from '@polyforge/pf-core/errors';
import { INSTALL_KIT_SCRIPT, PACKAGE_FIND } from '@polyforge/shared';

// 数据迁移 on the target host B (lanes/D29/MIGX-DESIGN/design.md, owner 12-04; interface lanes/D29/MIGX-SVC/interface.md):
// /api/migrations and the jobs behind it. A job belongs to this host: its state, its one-time private key and its bytes
// stay in <state>/migrations/<id>/ and the workspace's v02-import/, so a page closing changes nothing and a restart
// picks every unfinished transfer up again (the .part's size is the offset). Three transports bring a package into
// <ws>/v02-import/<pkg8>/package/<name>: the ssh stream (`tail -c +N`, resumable, any machine), the same-machine direct
// write (migration-samehost.ts; never resumed, redone from 0) and the Mac app's local pump (mac-local: B only watches
// the .part and checks it). 「导入」 then hands the placed package to landPackage (import-v02-upload.ts).
// Every route is a station route behind the host login, same origin, writes admitted by the station; a step agent holds
// no host login, so none reaches them. Passwords live only in the request and the ssh child's environment.

type Status = 'login' | 'ready' | 'transferring' | 'reconnecting' | 'waiting-pump' | 'verifying' | 'importable' | 'imported' | 'canceled' | 'failed' | 'needs-auth';
type Docker = Probe['docker'];
type SshSource = { kind: 'ssh'; label: string; host: string; port: number; user: string; container?: string; path?: string };
/** `container` absent: a file on the Mac itself. */
type MacSource = { kind: 'mac-local'; label: string; engine: string; container?: string; path: string };
type Job = {
  version: 1; id: string; createdAt: number; updatedAt: number; host: string;
  workspace: { path: string; name: string };
  source: SshSource | MacSource;
  status: Status;
  transport?: 'samehost' | 'stream' | 'mac-local'; fallbackReason?: string;
  sameMachine?: boolean; docker?: Docker; dockerBin?: string; root?: boolean; uid?: number;
  package?: { name: string; size: number; sha256?: string };
  /** The source's .sha256, its mtime (s), whether its container ran when the transfer started. */
  expected?: string; mtime?: number; containerRunning?: boolean;
  received: number; attempt?: number;
  error?: { code: string; message: string };
  keyRemoved: boolean; keyInstalledAt?: number; knownHostGiven?: boolean; hostKeyChanged?: boolean;
  publicKey?: string; oneLiner?: string; pendingHostKey?: { line: string; fingerprint: string };
  import?: { importId: string; dir: string; sessionId?: string; title?: string; sessionError?: string };
  sourceTemp?: string; remotePidfile?: string; samehost?: SamehostPlan;
  /** The placed package's absolute path, once importable. */
  file?: string;
};

export type MigrationsOptions = ImportV02Deps & {
  /** This Bundle's migrate-v02 directory, the export kit's source (exportKit). */
  kit?: string;
  /** Tests replace these. */
  tools?: SshTools;
  hostName?: string;
  freeBytes?: (path: string) => Promise<number>;
  bootId?: () => string;
  selfContainer?: () => string | undefined;
  timings?: Partial<Timings>;
};
type Timings = { backoff: number[]; watchdog: number; tick: number; pumpIdle: number; keySweep: number; keyLifetime: number };
const defaultTimings: Timings = { backoff: [1, 2, 4, 8, 15, 30].map(s => s * 1000), watchdog: 20_000, tick: 1000, pumpIdle: 30_000,
  keySweep: 3600_000, keyLifetime: 25 * 3600_000 };

const route = /^\/api\/migrations(?:\/(kit|[0-9a-f]{16})(?:\/(login|containers|packages|start|cancel|retry|pumped|import|kit))?)?$/;
/** A job holding this host's one transfer slot. */
const occupying: ReadonlySet<Status> = new Set(['transferring', 'reconnecting', 'waiting-pump', 'verifying']);
const cancelable: ReadonlySet<Status> = new Set(['login', 'ready', 'transferring', 'reconnecting', 'waiting-pump', 'verifying', 'failed', 'needs-auth']);
const deletable: ReadonlySet<Status> = new Set(['importable', 'imported', 'canceled', 'failed', 'needs-auth']);
/** Finished jobs whose private key goes once the public one is gone (or expired). */
const finished: ReadonlySet<Status> = new Set(['importable', 'imported', 'canceled']);
const maxBody = 64 * 1024;
const control = /[\x00-\x1f\x7f]/;
const defaultCodes: Record<number, string> = { 400: 'invalid', 404: 'not-found', 405: 'method', 409: 'state', 413: 'invalid', 415: 'invalid' };

const fail = (status: number, code: string, message: string, extra: Data = {}) => new HttpError(status, message, { ok: false, code, ...extra });
const errno = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;
const copy = {
  unreachable: (host: string, port: number) => `目标主机连不上 ${host}:${port}。请确认它能访问那台机器。`,
  password: '密码不对，或这台机器不允许密码登录。可以改用「执行一行命令」。',
  notInstalled: '那台机器还没有装上临时钥匙。请在那台机器上执行那一行命令，再点继续。',
  keyRejected: '那台机器拒绝了临时钥匙（可能已过期或被删除），请重新登录。',
  hostKeyChanged: '那台机器的指纹与确认过的不一致，请重新登录并核对指纹。',
  dockerDenied: '这个账号不能使用 docker。请改用 root 登录，或把账号加入 docker 组；数据包如果就在机器的目录里，也可以选「机器本身的目录」。',
  dockerAbsent: '那台机器上没有 docker。数据包如果就在机器的目录里，请选「机器本身的目录」。',
  stopped: '这个容器没有运行，列不出数据包。可以先在旧环境启动它，或直接输入数据包路径。',
  notFound: '没有找到数据包。请确认已在旧环境完成导出，或输入导出时给出的路径。',
  notPackage: '这个文件不是导出的数据包（读不到 manifest.json）。',
  changed: '数据包在传输中被改动，已从头重新传。',
  mismatch: '传完的文件与原包不一致，已删除。请重新传输。',
  samehostRedo: '复制中断，已清掉半截文件，正在从头重来。',
  vanished: '数据包在那台机器上不见了。',
  kitMissing: '目标主机没有导出工具，请先升级它。',
  kitStopped: '这个容器没有运行，装不进去。请先在旧环境启动它。',
  /** The install script's failure, in a container or on the machine itself; its exit 33 (a skills directory not writable) in words. */
  kitFailed: (container: boolean, code: number | null, line: string) => `装不进${container ? '这个容器' : '这台机器'}：${code === 33
    ? `${container ? '容器的默认用户' : '登录用户'}写不了自己的家目录（${line || `exit ${code}`}）` : line || `exit ${code}`}`,
};

function hostLabel(): string {
  return hostname().replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 64) || 'host';
}

/** The UTC stamp of `at` for authorized_keys' expiry-time, `YYYYMMDDHHMMZ`. */
function expiryStamp(at: number): string {
  return `${new Date(at).toISOString().slice(0, 16).replace(/[-T:]/g, '')}Z`;
}

/** A process's start time (field 22 of /proc/<pid>/stat), which a reused pid does not share; undefined when it is gone. */
function processStart(pid: number): string | undefined {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return text.slice(text.lastIndexOf(')') + 2).split(' ')[19];
  } catch { return; }
}

/** An EWMA rate and the time bytes last arrived, fed with the received count once a tick. */
class Meter {
  received: number;
  rate = 0;
  lastBytesAt = Date.now();
  retryAt?: number;
  private at = Date.now();
  constructor(received: number) { this.received = received; }
  update(received: number): void {
    const now = Date.now();
    const seconds = (now - this.at) / 1000;
    if (received !== this.received) this.lastBytesAt = now;
    if (seconds > 0) {
      const instant = Math.max(0, received - this.received) / seconds;
      this.rate = this.rate ? 0.7 * this.rate + 0.3 * instant : instant;
    }
    this.received = received;
    this.at = now;
  }
}

type Live = { abort: AbortController; done: Promise<void>; meter: Meter };

export function createMigrations(options: MigrationsOptions): { handle: RouteHandler; close(): Promise<void> } {
  const tools = options.tools ?? defaultTools;
  const timings = { ...defaultTimings, ...options.timings };
  const host = options.hostName ?? hostLabel();
  const freeBytes = options.freeBytes ?? (async (path: string) => {
    const stats = await statfs(path);
    return stats.bavail * stats.bsize;
  });
  const bootId = options.bootId ?? (() => readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim());
  const selfContainer = options.selfContainer ?? (() => {
    try { return selfContainerId(readFileSync('/proc/self/mountinfo', 'utf8')); } catch { return; }
  });
  const owner = `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`;
  const root = join(options.state, 'migrations');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const jobs = new Map<string, Job>();
  const live = new Map<string, Live>();
  const queues = new Map<string, Promise<unknown>>();
  let closing = false;

  const jobDir = (id: string) => join(root, id);
  const partOf = (job: Job) => join(job.workspace.path, importDirName, `.part-${job.id}`);
  const targetOf = (job: Job): Target => {
    const source = job.source as SshSource;
    return { host: source.host, port: source.port, user: source.user };
  };
  const dockerOf = (job: Job) => {
    const bin = job.dockerBin ? q(job.dockerBin) : 'docker';
    return job.docker === 'sudo' ? `sudo -n ${bin}` : bin;
  };
  const ssh = (job: Job, command: string, extra: { input?: string | Buffer; timeoutMs?: number; signal?: AbortSignal } = {}) =>
    runKey(tools, jobDir(job.id), targetOf(job), command, { timeoutMs: 60_000, ...extra });
  const partSize = (job: Job) => {
    try { return statSync(partOf(job)).size; } catch { return 0; }
  };

  function save(job: Job, patch: Partial<Job> = {}): Job {
    Object.assign(job, patch, { updatedAt: Date.now() });
    for (const key of Object.keys(job) as (keyof Job)[]) if (job[key] === undefined) delete job[key];
    writeFileAtomic(join(jobDir(job.id), 'job.json'), `${JSON.stringify(job)}\n`);
    return job;
  }

  /** Runs `work` after every earlier operation on job `id`: one request or runner step at a time changes a job. */
  function serial<T>(id: string, work: () => Promise<T>): Promise<T> {
    const before = queues.get(id) ?? Promise.resolve();
    const next = before.then(work, work);
    const tail = next.catch(() => undefined);
    queues.set(id, tail);
    void tail.then(() => { if (queues.get(id) === tail) queues.delete(id); });
    return next;
  }

  // ── the per-job lock: one writer of a .part across processes (crash-equals-shutdown leaves a stale one) ──

  function lock(job: Job): boolean {
    const file = join(jobDir(job.id), 'lock');
    const start = processStart(process.pid);
    for (let tries = 0; tries < 2; tries++) {
      try {
        const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try { writeSync(fd, JSON.stringify({ pid: process.pid, start })); } finally { closeSync(fd); }
        return true;
      } catch (error) {
        if (errno(error) !== 'EEXIST') throw error;
        const held = readSmallFile(file, 4096);
        let holder: { pid?: unknown; start?: unknown } = {};
        try { if (held.kind === 'file') holder = JSON.parse(held.bytes.toString('utf8')); } catch { /* damaged: stale */ }
        if (typeof holder.pid === 'number' && typeof holder.start === 'string' && processStart(holder.pid) === holder.start) {
          return holder.pid === process.pid;
        }
        rmSync(file, { force: true });
      }
    }
    return false;
  }
  function unlock(job: Job) {
    rmSync(join(jobDir(job.id), 'lock'), { force: true });
  }

  // ── views ──

  function view(job: Job): Data {
    const source = job.source.kind === 'ssh'
      ? { kind: 'ssh', label: job.source.label, host: job.source.host, port: job.source.port, user: job.source.user,
        ...(job.source.container && { container: job.source.container }), ...(job.source.path && { path: job.source.path }) }
      : { kind: 'mac-local', label: job.source.label, ...(job.source.container && { container: job.source.container }), path: job.source.path };
    const meter = live.get(job.id)?.meter;
    const size = job.package?.size ?? 0;
    // The Mac app resumes its pump from this count: for mac-local it is the .part's size at this moment.
    const received = job.transport === 'mac-local' && occupying.has(job.status) ? partSize(job) : meter ? meter.received : job.received;
    const progress = occupying.has(job.status) && job.package ? {
      received, size, rate: Math.round(meter?.rate ?? 0),
      eta: meter && meter.rate > 0 ? Math.ceil(Math.max(0, size - received) / meter.rate) : null,
      stalledFor: meter ? Math.floor((Date.now() - meter.lastBytesAt) / 1000) : 0, attempt: job.attempt ?? 0,
      ...(job.status === 'reconnecting' && meter?.retryAt && { retryIn: Math.max(0, Math.ceil((meter.retryAt - Date.now()) / 1000)) }),
    } : undefined;
    return {
      id: job.id, createdAt: job.createdAt, updatedAt: job.updatedAt, host: job.host, workspace: job.workspace, source, status: job.status,
      ...(job.transport && { transport: job.transport }), ...(job.fallbackReason && { fallbackReason: job.fallbackReason }),
      ...(job.sameMachine !== undefined && { sameMachine: job.sameMachine }), ...(job.docker && { docker: job.docker }),
      ...(job.package && { package: { name: job.package.name, size: job.package.size, ...(job.package.sha256 && { sha256: job.package.sha256 }) } }),
      ...(progress && { progress }), ...(job.error && { error: job.error }), keyRemoved: job.keyRemoved,
      ...(job.import && { import: job.import }),
      ...(job.status === 'login' && { publicKey: job.publicKey, oneLiner: job.oneLiner, ...(job.pendingHostKey && { hostKey: job.pendingHostKey }) }),
      ...(job.source.kind === 'mac-local' && { partPath: partOf(job), received }),
    };
  }

  function find(id: string): Job {
    const job = jobs.get(id);
    if (!job) throw fail(404, 'not-found', '主机上没有这个迁移任务。');
    return job;
  }

  function holder(except?: string): Job | undefined {
    for (const job of jobs.values()) if (job.id !== except && occupying.has(job.status)) return job;
  }
  function claimSlot(job: Job) {
    const other = holder(job.id);
    if (other) throw fail(409, 'busy', '这台主机正在进行另一个传输，请等它结束或取消后再试。', { busyJob: other.id });
  }

  // ── runners: one background task per transferring job; aborting one never writes a status ──

  function launch(job: Job, work: (signal: AbortSignal, meter: Meter) => Promise<void>) {
    if (closing || live.has(job.id)) return;
    if (!lock(job)) return;
    const abort = new AbortController();
    const meter = new Meter(job.transport === 'stream' || job.transport === 'mac-local' ? partSize(job) : 0);
    const entry: Live = { abort, meter, done: Promise.resolve() };
    live.set(job.id, entry);
    entry.done = (async () => {
      try { await work(abort.signal, meter); }
      catch (error) {
        if (!abort.signal.aborted && jobs.get(job.id) === job && occupying.has(job.status)) {
          try { save(job, { status: 'failed', error: { code: 'internal', message: errorText(error) } }); }
          catch { /* the state directory is gone: nothing to record */ }
        }
      } finally {
        if (live.get(job.id) === entry) live.delete(job.id);
        unlock(job);
      }
    })();
  }

  async function stopRunner(id: string): Promise<void> {
    const entry = live.get(id);
    if (!entry) return;
    entry.abort.abort();
    await entry.done;
  }

  /** A tick that feeds the meter until `signal` ends; `measure` answers the received count. */
  function ticking(signal: AbortSignal, meter: Meter, measure: () => number, also?: () => void) {
    const timer = setInterval(() => {
      meter.update(measure());
      also?.();
    }, timings.tick);
    const stop = () => clearInterval(timer);
    signal.addEventListener('abort', stop, { once: true });
    return stop;
  }

  async function backoff(job: Job, meter: Meter, signal: AbortSignal, reason: string): Promise<void> {
    const attempt = job.attempt ?? 0;
    const wait = timings.backoff[Math.min(attempt, timings.backoff.length - 1)];
    meter.retryAt = Date.now() + wait;
    save(job, { status: 'reconnecting', attempt: attempt + 1, error: { code: 'disconnected', message: reason || '连接中断' } });
    await sleep(wait, undefined, { signal }).catch(() => undefined);
    meter.retryAt = undefined;
  }

  function needsAuth(job: Job, failure: SshFailure) {
    save(job, { status: 'needs-auth', hostKeyChanged: failure === 'host-key' || undefined,
      error: { code: 'auth-failed', message: failure === 'host-key' ? copy.hostKeyChanged : copy.keyRejected } });
  }

  /** Moves the verified .part to <ws>/v02-import/<pkg8>/package/<name>; refuses a <pkg8> that holds another package. */
  async function place(job: Job, sha256: string): Promise<'placed' | 'conflict'> {
    const ws = job.workspace.path;
    const record = await readRecord(join(ws, importDirName, sha256.slice(0, 8), 'import.json')).catch(() => ({ importId: '' }));
    if (record && record.importId !== sha256) return 'conflict';
    const file = join(ws, packagePath(sha256, job.package!.name));
    await mkdir(dirname(file), { recursive: true, mode: 0o755 });
    await rename(partOf(job), file);
    save(job, { status: 'importable', file, package: { ...job.package!, sha256 }, received: job.package!.size, error: undefined, attempt: undefined });
    return 'placed';
  }

  async function hashFile(path: string, signal: AbortSignal): Promise<string> {
    const hash = createHash('sha256');
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      for await (const chunk of handle.createReadStream({ highWaterMark: 1024 * 1024, autoClose: false })) {
        if (signal.aborted) throw new Error('aborted');
        hash.update(chunk as Buffer);
      }
    } finally { await handle.close(); }
    return hash.digest('hex');
  }

  function conflictError(job: Job) {
    return { code: 'conflict', message: `${importDirName}/${job.package?.sha256?.slice(0, 8) ?? ''} 已属于另一个数据包，请先移走它再重新传输。` };
  }

  /** The remote cleanup in one ssh: stop a same-machine run, remove the stopped container's copy, remove the key. */
  async function cleanupRemote(job: Job, { stop = false, temp = false, key = false }: { stop?: boolean; temp?: boolean; key?: boolean }): Promise<void> {
    if (job.source.kind !== 'ssh') return;
    const parts: string[] = [];
    if (stop && job.samehost && job.package) {
      parts.push(stopCommand({ id: job.id, plan: job.samehost, pkg8: (job.expected ?? job.package.sha256 ?? '').slice(0, 8), name: packageName(job) }));
    }
    if (temp && job.sourceTemp) parts.push(`rm -rf ${q(`/tmp/pf-migx-${job.id}`)}`);
    const removing = key && !job.keyRemoved;
    if (removing) parts.push(`TAG=${q(`pf-migx:${job.id}:`)} sh -s`);
    if (!parts.length) return;
    const outcome = await ssh(job, parts.join('; '), { input: removing ? removeScript : '', timeoutMs: 30_000 });
    const failure = sshFailure(outcome);
    if (jobs.get(job.id) !== job) return;
    // The key refused: it is not there (removed, never installed, expired) — nothing is left to remove.
    if (removing && (failure === 'auth' || (!failure && outcome.code === 0))) save(job, { keyRemoved: true });
    if (temp && !failure) save(job, { sourceTemp: undefined });
    if (stop && !failure) save(job, { remotePidfile: undefined });
    dropPrivateKey(job);
  }

  function dropPrivateKey(job: Job) {
    const expired = Date.now() > (job.keyInstalledAt ?? job.createdAt) + timings.keyLifetime;
    if ((job.keyRemoved && finished.has(job.status)) || expired) {
      void rm(join(jobDir(job.id), 'id_ed25519'), { force: true });
      void rm(join(jobDir(job.id), 'id_ed25519.pub'), { force: true });
    }
  }

  const packageName = (job: Job) => basename(packagePath('0'.repeat(64), job.package!.name));

  // ── the stream transfer (design §5) ──

  async function ensureTemp(job: Job, signal: AbortSignal): Promise<Outcome & { path?: string }> {
    const source = job.source as SshSource;
    if (job.sourceTemp) {
      const there = await ssh(job, `test -f ${q(job.sourceTemp)}`, { signal, timeoutMs: 30_000 });
      if (there.code === 0) return { ...there, path: job.sourceTemp };
      if (sshFailure(there)) return there;
    }
    const dir = `/tmp/pf-migx-${job.id}`;
    const temp = `${dir}/${basename(source.path!)}`;
    const copied = await ssh(job, `mkdir -p ${q(dir)} && ${dockerOf(job)} cp ${q(`${source.container}:${source.path}`)} ${q(`${dir}/`)}`,
      { signal, timeoutMs: 6 * 3600_000 });
    if (copied.code === 0) save(job, { sourceTemp: temp });
    return { ...copied, ...(copied.code === 0 && { path: temp }) };
  }

  async function runStream(job: Job, signal: AbortSignal, meter: Meter): Promise<void> {
    const source = job.source as SshSource;
    const part = partOf(job);
    let counted = partSize(job);
    meter.received = counted;
    let lastBytes = Date.now();
    const stopTick = ticking(signal, meter, () => counted);
    try {
      while (!signal.aborted) {
        let path = source.path!;
        let where: Place = { docker: dockerOf(job), container: source.container, running: job.containerRunning };
        if (source.container && !job.containerRunning) {
          const temp = await ensureTemp(job, signal);
          if (signal.aborted) return;
          const failure = sshFailure(temp);
          if (failure === 'auth' || failure === 'host-key') return needsAuth(job, failure);
          if (!temp.path) {
            if (failure) { await backoff(job, meter, signal, lastLine(temp.stderr)); continue; }
            save(job, { status: 'failed', error: { code: 'source-missing', message: `${copy.vanished}${lastLine(temp.stderr)}` } });
            return void await cleanupRemote(job, { temp: true });
          }
          path = temp.path;
          where = { docker: dockerOf(job) };
        }
        const probe = await ssh(job, inPlace(where, peekScript(path, 0)), { signal, timeoutMs: 30_000 });
        if (signal.aborted) return;
        const failure = sshFailure(probe);
        if (failure === 'auth' || failure === 'host-key') return needsAuth(job, failure);
        if (failure || probe.code !== 0) {
          if (!failure && where.running && /is not running|No such container/i.test(probe.stderr)) {
            save(job, { containerRunning: false });
            continue;
          }
          await backoff(job, meter, signal, lastLine(probe.stderr) || `ssh exit ${probe.code}`);
          continue;
        }
        const info = parsePeek(probe.stdout);
        if (!info) {
          if (job.sourceTemp) { save(job, { sourceTemp: undefined }); continue; }
          save(job, { status: 'failed', error: { code: 'source-missing', message: copy.vanished } });
          return;
        }
        const size = info.size;
        if (size !== job.package!.size || (!job.sourceTemp && info.mtime !== job.mtime)) {
          await truncate(part, 0).catch(error => { if (errno(error) !== 'ENOENT') throw error; });
          counted = 0;
          save(job, { package: { name: job.package!.name, size }, mtime: info.mtime, expected: info.sidecar, error: { code: 'source-changed', message: copy.changed } });
        } else if (info.sidecar && info.sidecar !== job.expected) save(job, { expected: info.sidecar, package: { ...job.package!, sha256: info.sidecar } });
        let offset = partSize(job);
        counted = offset;
        if (offset > size) {
          await truncate(part, 0);
          continue;
        }
        if (offset < size) {
          if (job.status !== 'transferring') save(job, { status: 'transferring' });
          lastBytes = Date.now();
          const command = inPlace(where, `tail -c +${offset + 1} -- ${q(path)}`);
          const { kill, done } = streamTo(tools, keyArgs(jobDir(job.id), targetOf(job), command), part, count => {
            counted += count;
            lastBytes = Date.now();
            if (job.status === 'reconnecting') save(job, { status: 'transferring' });
          });
          signal.addEventListener('abort', kill, { once: true });
          const watchdog = setInterval(() => { if (Date.now() - lastBytes > timings.watchdog) kill(); }, Math.min(1000, timings.watchdog));
          const streamed = await done;
          clearInterval(watchdog);
          signal.removeEventListener('abort', kill);
          if (signal.aborted) return;
          offset = partSize(job);
          counted = offset;
          if (offset < size) {
            const streamFailure = sshFailure(streamed);
            if (streamFailure === 'auth' || streamFailure === 'host-key') return needsAuth(job, streamFailure);
            await backoff(job, meter, signal, lastLine(streamed.stderr) || (streamed.code === null ? '超过 20 秒没有收到数据' : `ssh exit ${streamed.code}`));
            continue;
          }
          save(job, { attempt: 0, error: undefined });
        }
        save(job, { status: 'verifying', error: undefined });
        let expected = job.expected;
        if (!expected) {
          const summed = await ssh(job, inPlace(where, shaScript(path)), { signal, timeoutMs: 6 * 3600_000 });
          if (signal.aborted) return;
          const sumFailure = sshFailure(summed);
          if (sumFailure === 'auth' || sumFailure === 'host-key') return needsAuth(job, sumFailure);
          expected = sidecarSha(summed.stdout.toString('utf8'));
          if (!expected) { await backoff(job, meter, signal, lastLine(summed.stderr) || '读不到源文件的 sha256'); continue; }
          save(job, { expected });
        }
        const got = await hashFile(part, signal);
        if (signal.aborted) return;
        if (got !== expected) {
          await rm(part, { force: true });
          save(job, { status: 'failed', error: { code: 'sha-mismatch', message: copy.mismatch } });
          return void await cleanupRemote(job, { temp: true });
        }
        if (await place(job, got) === 'conflict') {
          await rm(part, { force: true });
          save(job, { status: 'failed', package: { ...job.package!, sha256: got }, error: conflictError(job) });
          return void await cleanupRemote(job, { temp: true });
        }
        return void await cleanupRemote(job, { temp: true, key: true });
      }
    } finally { stopTick(); }
  }

  // ── the same-machine direct write (design §4) ──

  async function runSame(job: Job, signal: AbortSignal, meter: Meter, recovering: boolean): Promise<void> {
    const source = job.source as SshSource;
    const plan = job.samehost!;
    const pkg8 = job.expected!.slice(0, 8);
    const name = packageName(job);
    const file = join(job.workspace.path, importDirName, pkg8, 'package', name);
    let redo = recovering;
    const stopTick = ticking(signal, meter, () => partSize(job), () => {
      if (job.status === 'transferring' && meter.received === 0 && statSafe(file)?.size === job.package!.size && !statSafe(partOf(job))) {
        save(job, { status: 'verifying' });
      }
    });
    try {
      while (!signal.aborted) {
        if (redo || job.remotePidfile) {
          const stopped = await ssh(job, stopCommand({ id: job.id, plan, pkg8, name }), { signal, timeoutMs: 60_000 });
          if (signal.aborted) return;
          const failure = sshFailure(stopped);
          if (failure === 'auth' || failure === 'host-key') return needsAuth(job, failure);
          if (failure) { await backoff(job, meter, signal, lastLine(stopped.stderr)); continue; }
          await rm(partOf(job), { force: true });
          save(job, { remotePidfile: undefined });
        }
        redo = true;
        save(job, { status: 'transferring', remotePidfile: `/tmp/pf-migx-${job.id}.pid` });
        meter.update(0);
        const ran = await runSamehost(tools, jobDir(job.id), targetOf(job), { id: job.id, plan, container: source.container, path: source.path!, pkg8, name }, signal);
        if (signal.aborted) return;
        const ok = /^ok ([0-9a-f]{64})$/m.exec(ran.stdout.toString('utf8'))?.[1];
        if (ran.code === 0 && ok === job.expected && statSafe(file)?.size === job.package!.size) {
          save(job, { status: 'importable', file, package: { ...job.package!, sha256: ok }, received: job.package!.size, remotePidfile: undefined, error: undefined, attempt: undefined });
          return void await cleanupRemote(job, { key: true });
        }
        if (ran.code === 7) {
          save(job, { status: 'failed', remotePidfile: undefined, error: { code: 'sha-mismatch', message: copy.mismatch } });
          return;
        }
        const failure = sshFailure(ran);
        if (failure === 'auth' || failure === 'host-key') return needsAuth(job, failure);
        if ((job.attempt ?? 0) >= 1) {
          await ssh(job, stopCommand({ id: job.id, plan, pkg8, name }), { timeoutMs: 30_000 });
          await rm(partOf(job), { force: true });
          save(job, { status: 'failed', remotePidfile: undefined,
            error: { code: 'samehost-failed', message: `在机器上复制失败：${lastLine(ran.stderr) || `退出码 ${ran.code}`}` } });
          return;
        }
        save(job, { status: 'reconnecting', attempt: (job.attempt ?? 0) + 1, error: { code: 'disconnected', message: copy.samehostRedo } });
      }
    } finally { stopTick(); }
  }

  function statSafe(path: string) {
    try { return statSync(path); } catch { return; }
  }

  // ── mac-local: the Mac app pumps the bytes; B watches the .part and checks it (design §6) ──

  async function watchPump(job: Job, signal: AbortSignal, meter: Meter): Promise<void> {
    let lastGrowth = Date.now();
    let last = partSize(job);
    meter.received = last;
    await new Promise<void>(resolve => {
      const stop = ticking(signal, meter, () => partSize(job), () => {
        const size = meter.received;
        if (size !== last) {
          last = size;
          lastGrowth = Date.now();
          if (job.status === 'waiting-pump') save(job, { status: 'transferring' });
        } else if (job.status === 'transferring' && Date.now() - lastGrowth > timings.pumpIdle) save(job, { status: 'waiting-pump' });
      });
      signal.addEventListener('abort', () => { stop(); resolve(); }, { once: true });
    });
  }

  async function verifyPumped(job: Job, signal: AbortSignal, meter: Meter): Promise<void> {
    meter.update(partSize(job));
    const got = await hashFile(partOf(job), signal);
    if (signal.aborted) return;
    if (got !== job.package!.sha256) {
      await rm(partOf(job), { force: true });
      save(job, { status: 'failed', error: { code: 'sha-mismatch', message: copy.mismatch } });
      return;
    }
    if (await place(job, got) === 'conflict') save(job, { status: 'failed', error: conflictError(job) });
  }

  function resume(job: Job, recovering = false) {
    if (!occupying.has(job.status)) return;
    if (job.transport === 'mac-local') {
      if (job.status === 'verifying') launch(job, (signal, meter) => verifyPumped(job, signal, meter));
      else launch(job, (signal, meter) => watchPump(job, signal, meter));
    } else if (job.transport === 'samehost') launch(job, (signal, meter) => runSame(job, signal, meter, recovering));
    else launch(job, (signal, meter) => runStream(job, signal, meter));
  }

  // ── source machine commands for the routes ──

  /**
   * Maps an ssh failure in a route after the login: the key refused moves the job to needs-auth, answered 409 (a 401 is
   * the host login's: a page signs in again on it); the network answers 502.
   */
  function routeFailure(job: Job, outcome: Outcome): HttpError | undefined {
    const failure = sshFailure(outcome);
    if (failure === 'auth' || failure === 'host-key') {
      needsAuth(job, failure);
      return fail(409, 'auth-failed', failure === 'host-key' ? copy.hostKeyChanged : copy.keyRejected);
    }
    if (failure) return fail(502, 'unreachable', `${copy.unreachable(targetOf(job).host, targetOf(job).port)}${lastLine(outcome.stderr) ? `（${lastLine(outcome.stderr)}）` : ''}`);
  }

  function requireDocker(job: Job) {
    if (job.docker === 'absent') throw fail(404, 'docker-absent', copy.dockerAbsent);
    if (job.docker === 'denied') throw fail(403, 'docker-denied', copy.dockerDenied);
  }

  async function containerState(job: Job, container: string): Promise<boolean> {
    requireDocker(job);
    const inspected = await ssh(job, `${dockerOf(job)} inspect -f '{{.State.Running}}' ${q(container)}`, { timeoutMs: 30_000 });
    const error = routeFailure(job, inspected);
    if (error) throw error;
    if (inspected.code !== 0) {
      if (/permission denied/i.test(inspected.stderr)) throw fail(403, 'docker-denied', copy.dockerDenied);
      throw fail(404, 'container-missing', '那台机器上没有这个容器。');
    }
    return inspected.stdout.toString('utf8').trim() === 'true';
  }

  type Found = { size: number; mtime: number; sidecar?: string; manifest?: ManifestSummary };

  /** Reads a package's size, mtime, .sha256 and manifest summary on the source; 'missing' or 'not-package' otherwise. */
  async function peek(job: Job, where: Place, path: string, manifest: boolean): Promise<Found | 'missing' | 'not-package'> {
    for (let bytes = manifest ? 256 * 1024 : 0; ; bytes *= 2) {
      let found: { size: number; mtime: number; sidecar?: string; head: Buffer } | undefined;
      if (where.container && !where.running) {
        const pull = (bytes ? bytes : 0) + 64 * 1024;
        const command = `sh -c ${q([`h=$(${where.docker} cp ${q(`${where.container}:${path}.sha256`)} - 2>/dev/null | tar -xOf - 2>/dev/null | head -n 1) || h=`,
          'echo "H ${h:--}"', `${where.docker} cp ${q(`${where.container}:${path}`)} - 2>/dev/null | head -c ${pull}`].join('\n'))}`;
        const out = await ssh(job, command, { timeoutMs: 60_000 });
        const error = routeFailure(job, out);
        if (error) throw error;
        const newline = out.stdout.indexOf(0x0a);
        const tar = out.stdout.subarray(newline + 1);
        const file = newline > 0 ? tarFirstFile(tar) : undefined;
        if (!file) return 'missing';
        found = { size: file.size, mtime: file.mtime, sidecar: sidecarSha(out.stdout.subarray(2, newline).toString('utf8')), head: tar.subarray(file.offset, file.offset + bytes) };
      } else {
        const out = await ssh(job, inPlace(where, peekScript(path, bytes)), { timeoutMs: 60_000 });
        const error = routeFailure(job, out);
        if (error) throw error;
        if (out.code !== 0 && where.running && /is not running/i.test(out.stderr)) throw fail(409, 'container-stopped', copy.stopped);
        found = parsePeek(out.stdout);
        if (!found) return 'missing';
      }
      if (!manifest) return { size: found.size, mtime: found.mtime, sidecar: found.sidecar };
      const read = readManifest(found.head, found.head.length >= found.size);
      if (read === 'not-package') return 'not-package';
      if (read !== 'more') return { size: found.size, mtime: found.mtime, sidecar: found.sidecar, manifest: read.summary };
      if (bytes >= 16 * 1024 * 1024) return { size: found.size, mtime: found.mtime, sidecar: found.sidecar };
    }
  }

  async function candidates(job: Job, where: Place): Promise<string[]> {
    const timeout = 'if command -v timeout >/dev/null 2>&1; then T="timeout 20"; else T=; fi';
    // A container: where v0.2.4 (/workspace), a v0.3 host (/workspace) and a bare-metal pf (anywhere under a home) keep
    // their workspaces; the machine itself: the login's HOME and the same three (a bare-metal pf's workspaces are often
    // outside that HOME). Ten levels down, past dependency trees (PACKAGE_FIND); a path found twice is listed once.
    const script = where.container
      ? `${timeout}; $T ${where.docker} exec ${q(where.container)} find /workspace /root /home ${PACKAGE_FIND} 2>/dev/null; true`
      : `${timeout}; $T find "$HOME" /workspace /root /home ${PACKAGE_FIND} 2>/dev/null; true`;
    const out = await ssh(job, `sh -c ${q(script)}`, { timeoutMs: 45_000 });
    const error = routeFailure(job, out);
    if (error) throw error;
    return [...new Set(out.stdout.toString('utf8').split('\n').filter(line => line.startsWith('/') && !control.test(line)))]
      .sort((a, b) => basename(b).localeCompare(basename(a))).slice(0, 20);
  }

  // ── request validation ──

  function exactKeys(input: Data, allowed: readonly string[], required: readonly string[] = allowed) {
    for (const key of Object.keys(input)) if (!allowed.includes(key)) throw fail(400, 'invalid', `不认识的字段：${key}`);
    for (const key of required) if (!(key in input)) throw fail(400, 'invalid', `缺少字段：${key}`);
  }
  const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= max && !control.test(value);
  const absolutePath = (value: unknown): value is string => text(value, 4096) && value.startsWith('/');
  const containerName = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value);
  const digest = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
  const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

  async function readEmpty(req: IncomingMessage): Promise<void> {
    if (req.headers['content-type'] !== undefined) {
      if (Object.keys(await readJson(req, 1024)).length) throw fail(400, 'invalid', '这个请求不带参数。');
      return;
    }
    for await (const chunk of req.iterator({ destroyOnReturn: false })) if ((chunk as Buffer).length) throw fail(400, 'invalid', '这个请求不带参数。');
  }

  function registered(path: unknown) {
    const list = options.workspaces.registered();
    if (!list) throw fail(503, 'registry-damaged', '工作空间登记文件已损坏，请先在「设置 → 工作空间」处理。');
    const entry = typeof path === 'string' ? list.find(row => row.path === path) : undefined;
    if (!entry) throw fail(404, 'workspace-missing', '工作空间未登记。');
    return { path: entry.path, name: entry.name };
  }

  // ── routes ──

  async function create(req: IncomingMessage, verify: () => void): Promise<Data> {
    const input = await readJson(req, maxBody);
    exactKeys(input, ['workspace', 'source']);
    const source = input.source as Data;
    if (!source || typeof source !== 'object' || Array.isArray(source)) throw fail(400, 'invalid', 'source 无效。');
    const workspace = enabledWorkspace(options.workspaces, input.workspace);
    const id = randomBytes(8).toString('hex');
    const now = Date.now();
    if (source.kind === 'ssh') {
      exactKeys(source, ['kind', 'host', 'port', 'user', 'label', 'knownHost'], ['kind', 'host', 'port', 'user', 'label']);
      const { host: address, port, user, label, knownHost } = source;
      if (typeof address !== 'string' || !/^(?!-)[A-Za-z0-9._:%-]{1,253}$/.test(address)) throw fail(400, 'invalid', '机器地址无效。');
      if (!Number.isSafeInteger(port) || (port as number) < 1 || (port as number) > 65535) throw fail(400, 'invalid', '端口无效。');
      if (typeof user !== 'string' || !/^[A-Za-z_][A-Za-z0-9._-]{0,31}$/.test(user)) throw fail(400, 'invalid', '用户名无效。');
      if (!text(label, 255)) throw fail(400, 'invalid', '名称无效。');
      if (knownHost !== undefined && (!text(knownHost, 16 * 1024) || knownHost.trim().split(/\s+/).length < 3)) throw fail(400, 'invalid', 'knownHost 不是一行 known_hosts。');
      verify();
      const dir = jobDir(id);
      await mkdir(dir, { mode: 0o700 });
      try {
        const publicKey = await keygen(tools, dir, `pf-migx:${id}:${host}`);
        let pendingHostKey: Job['pendingHostKey'];
        if (typeof knownHost === 'string') await writeFile(join(dir, 'known_hosts'), `${knownHost.trim()}\n`, { mode: 0o600 });
        else {
          pendingHostKey = await keyscan(tools, { host: address, port: port as number, user });
          if (!pendingHostKey) throw fail(502, 'unreachable', copy.unreachable(address, port as number));
        }
        const job: Job = { version: 1, id, createdAt: now, updatedAt: now, host, workspace,
          source: { kind: 'ssh', label, host: address, port: port as number, user }, status: 'login', received: 0, keyRemoved: false,
          knownHostGiven: typeof knownHost === 'string' || undefined, publicKey, oneLiner: oneLiner(publicKey, now), pendingHostKey };
        jobs.set(id, save(job));
        return { job: view(job) };
      } catch (error) {
        jobs.delete(id);
        await rm(dir, { recursive: true, force: true });
        throw error;
      }
    }
    if (source.kind !== 'mac-local') throw fail(400, 'invalid', 'source.kind 只能是 ssh 或 mac-local。');
    exactKeys(source, ['kind', 'engine', 'container', 'path', 'size', 'sha256'], ['kind', 'engine', 'path', 'size', 'sha256']);
    const { engine, container, path, size, sha256 } = source;
    if (!text(engine, 512) || (container !== undefined && !containerName(container)) || !absolutePath(path) || !count(size) || !digest(sha256)) {
      throw fail(400, 'invalid', 'mac-local 的参数无效。');
    }
    const other = holder();
    if (other) throw fail(409, 'busy', '这台主机正在进行另一个传输，请等它结束或取消后再试。', { busyJob: other.id });
    const dir = (await importDir(workspace.path, true))!;
    const name = basename(path);
    const record = await readRecord(join(dir, sha256.slice(0, 8), 'import.json'));
    if (record && record.importId !== sha256) throw fail(409, 'conflict', `${importDirName}/${sha256.slice(0, 8)} 已属于另一个数据包，请先移走它。`);
    const file = join(workspace.path, packagePath(sha256, name));
    const already = statSafe(file)?.size === size && await hashFile(file, new AbortController().signal) === sha256;
    if (!already) await checkSpace(dir, size, 0, freeBytes);
    verify();
    const late = holder();
    if (late) throw fail(409, 'busy', '这台主机正在进行另一个传输，请等它结束或取消后再试。', { busyJob: late.id });
    await mkdir(jobDir(id), { mode: 0o700 });
    const job: Job = { version: 1, id, createdAt: now, updatedAt: now, host, workspace,
      source: { kind: 'mac-local', label: container ?? path, engine, ...(container !== undefined && { container }), path }, transport: 'mac-local',
      status: already ? 'importable' : 'transferring', package: { name, size, sha256 }, expected: sha256, received: already ? size : 0, keyRemoved: true,
      ...(already && { file }) };
    if (!already) await (await open(partOf(job), constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o644)).close();
    jobs.set(id, save(job));
    resume(job);
    return { job: view(job) };
  }

  function oneLiner(publicKey: string, now: number): string {
    return `umask 077; mkdir -p ~/.ssh && printf '%s\\n' ${q(`restrict,expiry-time="${expiryStamp(now + 24 * 3600_000)}" ${publicKey}`)} >> ~/.ssh/authorized_keys`;
  }

  async function login(job: Job, req: IncomingMessage, verify: () => void): Promise<Data> {
    const input = await readJson(req, maxBody);
    if (input.method === 'password') exactKeys(input, ['method', 'password', 'confirmHostKey']);
    else if (input.method === 'installed') exactKeys(input, ['method', 'confirmHostKey']);
    else throw fail(400, 'invalid', 'method 只能是 password 或 installed。');
    if (input.confirmHostKey !== true) throw fail(400, 'invalid', '请先确认那台机器的指纹。');
    const { password } = input;
    if (input.method === 'password' && (typeof password !== 'string' || !password.length || password.length > 4096 || /[\0\n\r]/.test(password))) {
      throw fail(400, 'invalid', '密码无效。');
    }
    if (job.status !== 'login') throw fail(409, 'state', '这个任务不在等待登录。');
    verify();
    const dir = jobDir(job.id);
    const target = targetOf(job);
    if (job.pendingHostKey) await writeFile(join(dir, 'known_hosts'), `${job.pendingHostKey.line}\n`, { mode: 0o600 });
    if (typeof password === 'string') {
      const installed = await runPassword(tools, dir, target, password, `PUB=${q(job.publicKey!)} sh -s`, installScript);
      const failure = sshFailure(installed);
      if (failure === 'auth') throw fail(401, 'auth-failed', copy.password);
      if (failure === 'host-key') throw fail(401, 'auth-failed', copy.hostKeyChanged);
      if (failure) throw fail(502, 'unreachable', copy.unreachable(target.host, target.port));
      if (installed.code !== 0) throw fail(502, 'install-failed', `在那台机器上装临时钥匙失败（退出码 ${installed.code}）：${lastLine(installed.stderr)}`);
    }
    const probed = await ssh(job, probeCommand, { timeoutMs: 30_000 });
    const failure = sshFailure(probed);
    if (failure === 'auth') throw fail(401, 'auth-failed', typeof password === 'string' ? copy.keyRejected : copy.notInstalled);
    if (failure === 'host-key') throw fail(401, 'auth-failed', copy.hostKeyChanged);
    const probe = parseProbe(probed.stdout.toString('utf8'));
    if (failure || !probe) throw fail(502, 'unreachable', `${copy.unreachable(target.host, target.port)}${lastLine(probed.stderr) ? `（${lastLine(probed.stderr)}）` : ''}`);
    let boot = '';
    try { boot = bootId(); } catch { /* none: never the same machine */ }
    save(job, { status: 'ready', sameMachine: Boolean(probe.boot) && probe.boot === boot, docker: probe.docker, dockerBin: probe.dockerBin, root: probe.root, uid: probe.uid,
      keyInstalledAt: Date.now(), keyRemoved: false, publicKey: undefined, oneLiner: undefined, pendingHostKey: undefined, hostKeyChanged: undefined, error: undefined });
    return { job: view(job) };
  }

  function requireReady(job: Job) {
    if (job.source.kind !== 'ssh' || job.status !== 'ready') throw fail(409, 'state', '请先登录那台机器。');
  }

  async function containers(job: Job, url: URL, verify: () => void): Promise<Data> {
    if (url.search) throw fail(400, 'invalid', '这个接口不接受查询参数。');
    requireReady(job);
    requireDocker(job);
    // Only the fields shown: `{{json .}}` makes docker size every container (over a minute on a busy machine).
    const listed = await ssh(job, `${dockerOf(job)} ps -a --no-trunc --format '{{.ID}}{{"\\t"}}{{.Names}}{{"\\t"}}{{.Image}}{{"\\t"}}{{.State}}{{"\\t"}}{{.Labels}}'`, { timeoutMs: 30_000 });
    const error = routeFailure(job, listed);
    if (error) throw error;
    if (listed.code !== 0) {
      if (/permission denied/i.test(listed.stderr)) throw fail(403, 'docker-denied', copy.dockerDenied);
      throw fail(502, 'unreachable', `读不到那台机器的容器列表：${lastLine(listed.stderr)}`);
    }
    const self = job.sameMachine ? selfContainer() : undefined;
    const rows = listed.stdout.toString('utf8').split('\n').flatMap(line => {
      const [id, name = '', image = '', state = '', labels = ''] = line.split('\t');
      if (!/^[0-9a-f]{64}$/.test(id) || id === self) return [];
      // Another v0.3 host (compose service station) exports from its own 「⋯ → 导出」: no source to install into.
      if (/(?:^|,)com\.docker\.compose\.service=station(?:,|$)/.test(labels)) return [{ id, name, image, state, candidate: false, host: true }];
      return [{ id, name, image, state,
        candidate: /(?:^|,)com\.docker\.compose\.service=workstation/.test(labels) || /polyforge|workstation/i.test(image) }];
    });
    verify();
    return { containers: rows };
  }

  async function packages(job: Job, url: URL, verify: () => void): Promise<Data> {
    for (const key of url.searchParams.keys()) if (key !== 'container' && key !== 'path') throw fail(400, 'invalid', `不认识的参数：${key}`);
    const container = url.searchParams.get('container') ?? undefined;
    const path = url.searchParams.get('path') ?? undefined;
    if (container !== undefined && !containerName(container)) throw fail(400, 'invalid', '容器无效。');
    if (path !== undefined && !absolutePath(path)) throw fail(400, 'invalid', '路径须是绝对路径。');
    requireReady(job);
    const where: Place = { docker: dockerOf(job), container, running: container ? await containerState(job, container) : undefined };
    if (container && !where.running && !path) throw fail(409, 'container-stopped', copy.stopped);
    const paths = path ? [path] : await candidates(job, where);
    const found: Data[] = [];
    for (const candidate of paths) {
      const read = await peek(job, where, candidate, true);
      if (typeof read === 'string') {
        if (path) throw fail(422, 'not-package', read === 'missing' ? copy.notFound : copy.notPackage);
        continue;
      }
      found.push({ path: candidate, size: read.size, mtime: read.mtime * 1000, ...(read.sidecar && { sha256: read.sidecar }), ...(read.manifest && { manifest: read.manifest }) });
    }
    verify();
    return { packages: found };
  }

  /**
   * 「把导出工具装进…」: this host's export kit through the job's key (INSTALL_KIT_SCRIPT) into a running container on the
   * source, as its default user, or without `container` into the machine itself, as the SSH login user (a bare-metal pf,
   * polyforge#319). The job stays as it is; trying again installs again.
   */
  async function installKit(job: Job, req: IncomingMessage, verify: () => void): Promise<Data> {
    const input = await readJson(req, maxBody);
    exactKeys(input, ['container'], []);
    const { container } = input;
    if (container !== undefined && !containerName(container)) throw fail(400, 'invalid', '容器无效。');
    requireReady(job);
    const kit = await exportKit(options.kit);
    if (!kit) throw fail(404, 'kit-missing', copy.kitMissing);
    verify();
    if (container !== undefined && !await containerState(job, container)) throw fail(409, 'container-stopped', copy.kitStopped);
    const where: Place = { docker: dockerOf(job), container, running: container !== undefined };
    const outcome = await ssh(job, inPlace(where, INSTALL_KIT_SCRIPT, true), { input: gunzipSync(kit.bytes), timeoutMs: 60_000 });
    const error = routeFailure(job, outcome);
    if (error) throw error;
    if (outcome.code !== 0) throw fail(502, 'install-failed', copy.kitFailed(container !== undefined, outcome.code, lastLine(outcome.stderr)));
    return { installed: outcome.stdout.toString('utf8').split('\n').filter(line => line.startsWith('/') && !control.test(line)) };
  }

  async function start(job: Job, req: IncomingMessage, verify: () => void): Promise<Data> {
    const input = await readJson(req, maxBody);
    exactKeys(input, ['container', 'path'], ['path']);
    const { container, path } = input;
    if (container !== undefined && !containerName(container)) throw fail(400, 'invalid', '容器无效。');
    if (!absolutePath(path)) throw fail(400, 'invalid', '路径须是绝对路径。');
    requireReady(job);
    verify();
    claimSlot(job);
    const workspace = enabledWorkspace(options.workspaces, job.workspace.path);
    const where: Place = { docker: dockerOf(job), container, running: container ? await containerState(job, container) : undefined };
    const read = await peek(job, where, path, false);
    if (typeof read === 'string') throw fail(422, 'not-package', copy.notFound);
    const source = job.source as SshSource;
    const same = source.path === path && source.container === container && job.package?.size === read.size && job.mtime === read.mtime;
    const dir = (await importDir(workspace.path, true))!;
    if (!same) await rm(partOf(job), { force: true });
    const name = basename(path);
    const patch: Partial<Job> = { source: { ...source, container, path }, package: { name, size: read.size, ...(read.sidecar && { sha256: read.sidecar }) },
      expected: read.sidecar, mtime: read.mtime, containerRunning: where.running, error: undefined, attempt: 0, fallbackReason: undefined, samehost: undefined };
    if (!same && job.sourceTemp) await cleanupRemote(job, { temp: true });
    if (read.sidecar) {
      const pkg8 = read.sidecar.slice(0, 8);
      const record = await readRecord(join(dir, pkg8, 'import.json'));
      if (record && record.importId !== read.sidecar) throw fail(409, 'conflict', `${importDirName}/${pkg8} 已属于另一个数据包，请先移走它。`);
      const file = join(workspace.path, packagePath(read.sidecar, name));
      if (statSafe(file)?.size === read.size && await hashFile(file, new AbortController().signal) === read.sidecar) {
        save(job, { ...patch, status: 'importable', transport: undefined, file, received: read.size });
        await cleanupRemote(job, { key: true, temp: true });
        return { job: view(job) };
      }
    }
    let transport: 'samehost' | 'stream' = 'stream';
    let fallbackReason: string | undefined;
    if (job.sameMachine) {
      const judged = await judge({ tools, dir: jobDir(job.id), target: targetOf(job), id: job.id, importDir: dir, workspace: workspace.path,
        docker: dockerOf(job), uid: job.uid ?? -1, root: job.root === true, self: selfContainer(), owner, sidecar: read.sidecar });
      if ('failure' in judged) {
        if (judged.failure !== 'network') {
          needsAuth(job, judged.failure);
          throw fail(409, 'auth-failed', judged.failure === 'host-key' ? copy.hostKeyChanged : copy.keyRejected);
        }
        throw fail(502, 'unreachable', `${copy.unreachable(targetOf(job).host, targetOf(job).port)}${judged.message ? `（${judged.message}）` : ''}`);
      }
      if ('plan' in judged) {
        transport = 'samehost';
        patch.samehost = judged.plan;
      } else fallbackReason = judged.reason;
    }
    await checkSpace(dir, read.size, transport === 'samehost' ? 0 : partSize(job), freeBytes);
    claimSlot(job);
    save(job, { ...patch, status: 'transferring', transport, fallbackReason, received: transport === 'stream' ? partSize(job) : 0 });
    resume(job);
    return { job: view(job) };
  }

  async function cancel(job: Job, req: IncomingMessage, verify: () => void): Promise<Data> {
    await readEmpty(req);
    if (!cancelable.has(job.status)) throw fail(409, 'state', '这个任务已经结束，不能取消。');
    verify();
    await stopRunner(job.id);
    if (!cancelable.has(job.status)) throw fail(409, 'state', '这个任务已经结束，不能取消。');
    await rm(partOf(job), { force: true });
    save(job, { status: 'canceled', error: undefined, attempt: undefined });
    // A same-machine run keeps copying after its ssh ended: it is killed through its pidfile before the .part goes again.
    await cleanupRemote(job, { stop: job.transport === 'samehost', temp: true, key: true });
    await rm(partOf(job), { force: true });
    return { job: view(job) };
  }

  async function retry(job: Job, req: IncomingMessage, verify: () => void): Promise<Data> {
    await readEmpty(req);
    if (job.status === 'failed') {
      verify();
      claimSlot(job);
      if (job.transport === 'mac-local') {
        await (await open(partOf(job), constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o644)).close();
      } else await rm(partOf(job), { force: true });
      save(job, { status: 'transferring', error: undefined, attempt: 0, received: 0 });
      resume(job, job.transport === 'samehost');
      return { job: view(job) };
    }
    if (job.status === 'needs-auth' && job.source.kind === 'ssh') {
      verify();
      const dir = jobDir(job.id);
      let pendingHostKey: Job['pendingHostKey'];
      if (job.hostKeyChanged || !job.knownHostGiven) {
        pendingHostKey = await keyscan(tools, targetOf(job));
        if (!pendingHostKey) throw fail(502, 'unreachable', copy.unreachable(targetOf(job).host, targetOf(job).port));
      }
      const publicKey = await keygen(tools, dir, `pf-migx:${job.id}:${host}`);
      save(job, { status: 'login', publicKey, oneLiner: oneLiner(publicKey, Date.now()), pendingHostKey, keyRemoved: false, error: undefined });
      return { job: view(job) };
    }
    throw fail(409, 'state', '只有失败或需重新登录的任务可以重试。');
  }

  async function pumped(job: Job, req: IncomingMessage, verify: () => void): Promise<Data> {
    const input = await readJson(req, 1024);
    exactKeys(input, ['size']);
    if (!Number.isSafeInteger(input.size) || (input.size as number) < 0) throw fail(400, 'invalid', 'size 无效。');
    if (job.transport !== 'mac-local' || (job.status !== 'transferring' && job.status !== 'waiting-pump')) throw fail(409, 'state', '这个任务不在等待本机搬运。');
    const received = partSize(job);
    if (received !== input.size || received !== job.package!.size) throw fail(409, 'incomplete', '文件还没有搬完。', { received });
    verify();
    await stopRunner(job.id);
    save(job, { status: 'verifying', received });
    resume(job);
    return { job: view(job) };
  }

  async function importJob(job: Job, req: IncomingMessage, verify: () => void): Promise<Data> {
    await readEmpty(req);
    if (job.status !== 'importable' && job.status !== 'imported') throw fail(409, 'state', '数据包还没有传完。');
    verify();
    const landed = await landPackage(options, { workspace: job.workspace.path, file: job.file!, name: job.package!.name, size: job.package!.size,
      sha256: job.package!.sha256!, placed: true });
    const session = landed.session;
    save(job, { status: 'imported', import: { importId: landed.import.importId, dir: landed.import.dir,
      ...('id' in session ? { sessionId: session.id, title: session.title } : { sessionError: session.error }) } });
    return { job: view(job), session };
  }

  async function remove(job: Job, verify: () => void): Promise<Data> {
    if (!deletable.has(job.status)) throw fail(409, 'state', '进行中的任务请先取消。');
    verify();
    await stopRunner(job.id);
    if (job.status === 'failed' || job.status === 'needs-auth') await rm(partOf(job), { force: true });
    if (job.status !== 'needs-auth') await cleanupRemote(job, { stop: job.status === 'failed' && job.transport === 'samehost', temp: true, key: true });
    jobs.delete(job.id);
    await rm(jobDir(job.id), { recursive: true, force: true });
    return { ok: true };
  }

  /**
   * The packages this host imported (an import's id is its package's sha256): the page marks them among the found ones.
   * An undo, an import under way or a state it cannot read does not count.
   */
  async function importedPackages(): Promise<string[]> {
    const dir = join(options.state, 'imports');
    const names = await readdir(dir).catch(() => [] as string[]);
    const done = await Promise.all(names.filter(name => /^[0-9a-f]{64}$/.test(name)).sort().map(async name => {
      try { return JSON.parse(await readFile(join(dir, name, 'import-state.json'), 'utf8'))?.status === 'done' ? name : undefined; }
      catch { return undefined; }
    }));
    return done.filter((name): name is string => name !== undefined);
  }

  async function list(url: URL, verify: () => void): Promise<Data> {
    for (const key of url.searchParams.keys()) if (key !== 'workspace') throw fail(400, 'invalid', `不认识的参数：${key}`);
    const workspace = url.searchParams.get('workspace');
    const asked = workspace === null ? undefined : registered(workspace).path;
    // A workspace whose directory is gone has no free space to tell: the page says so at 迁到 (`missing`, polyforge#319 e).
    const free = asked === undefined || !directoryAt(asked) ? undefined : await freeBytes(asked);
    const kit = await exportKit(options.kit);
    const imported = await importedPackages();
    // The workspaces a package can go to: a page on another host reaches this host through /api/migrations only.
    const workspaces = (options.workspaces.registered() ?? []).filter(row => !options.workspaces.disabledAt(row.path))
      .map(({ path, name }) => ({ path, name, ...(!directoryAt(path) && { missing: true }) }));
    verify();
    return { jobs: [...jobs.values()].sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id)).map(view),
      kit: kit ? { file: kitFile, size: kit.bytes.length, sha256: kit.sha256 } : null, workspaces, imported, ...(free !== undefined && { free }) };
  }

  const reads: Record<string, (job: Job, url: URL, verify: () => void) => Promise<Data>> = { containers, packages };
  const writes: Record<string, (job: Job, req: IncomingMessage, verify: () => void) => Promise<Data>> = { login, start, cancel, retry, pumped, import: importJob, kit: installKit };

  async function dispatch(req: IncomingMessage, res: ServerResponse, url: URL, verify: () => void, head?: string, action?: string): Promise<void> {
    const method = req.method;
    const plain = () => { if (url.search) throw fail(400, 'invalid', '这个接口不接受查询参数。'); };
    if (!head) {
      if (method === 'GET') return json(res, 200, await list(url, verify));
      plain();
      if (method === 'POST') return json(res, 200, await create(req, verify));
      throw fail(405, 'method', 'Method not allowed.');
    }
    if (head === 'kit') {
      if (method !== 'GET') throw fail(405, 'method', 'Method not allowed.');
      plain();
      const kit = await exportKit(options.kit);
      if (!kit) throw fail(404, 'kit-missing', copy.kitMissing);
      verify();
      res.writeHead(200, { 'content-type': 'application/gzip', 'content-length': String(kit.bytes.length),
        'content-disposition': `attachment; filename="${kitFile}"`, 'x-kit-sha256': kit.sha256 });
      res.end(kit.bytes);
      return;
    }
    const job = find(head);
    if (!action) {
      plain();
      if (method === 'GET') {
        verify();
        return json(res, 200, { job: view(job) });
      }
      if (method === 'DELETE') return json(res, 200, await serial(job.id, () => remove(job, verify)));
      throw fail(405, 'method', 'Method not allowed.');
    }
    if (reads[action]) {
      if (method !== 'GET') throw fail(405, 'method', 'Method not allowed.');
      return json(res, 200, await serial(job.id, () => reads[action](job, url, verify)));
    }
    if (method !== 'POST') throw fail(405, 'method', 'Method not allowed.');
    plain();
    return json(res, 200, await serial(job.id, () => writes[action](job, req, verify)));
  }

  // ── startup: read every job back, resume the unfinished, sweep keys ──

  function recover() {
    let names: string[] = [];
    try { names = readdirSync(root); } catch { return; }
    for (const id of names) {
      if (!/^[0-9a-f]{16}$/.test(id)) continue;
      const read = readSmallFile(join(root, id, 'job.json'), 1024 * 1024);
      if (read.kind !== 'file') continue;
      try {
        const job = JSON.parse(read.bytes.toString('utf8')) as Job;
        if (job?.version !== 1 || job.id !== id) continue;
        jobs.set(id, job);
      } catch { /* unreadable: left as it is */ }
    }
    for (const job of jobs.values()) {
      void rm(join(job.workspace.path, importDirName, `.nonce-${job.id}`), { force: true });
      resume(job, true);
    }
    sweep();
  }

  function sweep() {
    for (const job of jobs.values()) {
      if (job.source.kind !== 'ssh' || live.has(job.id)) continue;
      if (!job.keyRemoved && finished.has(job.status) && Date.now() < (job.keyInstalledAt ?? job.createdAt) + timings.keyLifetime) {
        void serial(job.id, () => cleanupRemote(job, { temp: true, key: true })).catch(() => undefined);
      } else dropPrivateKey(job);
    }
  }

  recover();
  const sweeper = setInterval(sweep, timings.keySweep);
  sweeper.unref();

  return {
    async handle(req, res, url, ctx) {
      const match = route.exec(url.pathname);
      if (!match) return false;
      try {
        await dispatch(req, res, url, ctx.verify, match[1], match[2]);
      } catch (error) {
        if (!req.complete && !res.destroyed) res.setHeader('connection', 'close');
        if (error instanceof HttpError) {
          throw new HttpError(error.status, error.message, { ...error.extra, ok: false, code: error.extra.code ?? defaultCodes[error.status] ?? 'error' });
        }
        throw error;
      }
      return true;
    },
    async close() {
      closing = true;
      clearInterval(sweeper);
      await Promise.allSettled([...live.keys()].map(stopRunner));
    },
  };
}
