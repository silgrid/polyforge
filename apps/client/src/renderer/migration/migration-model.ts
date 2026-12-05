// The 「数据迁移」 panel's pure rules: sizes and times in people's words, which step a job is at, whether the panel
// polls it, the ④ line for each status, a refusal's sentence by its code, and the history merged across hosts.
import { MIGRATION_COPY as copy } from '../../shared/migration-copy.ts';
import { MigrationError } from './migration-api.ts';
import type { JobStatus, MigrationJob, MacLocalSource } from './migration-api.ts';

/** '805 MB', '1.2 GB': binary units, one decimal below 100. */
export function bytes(value: number): string {
  if (!Number.isFinite(value) || value < 1024) return `${Math.max(0, Math.round(value || 0))} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = value / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit++; }
  return `${size >= 100 ? size.toFixed(0) : size.toFixed(1)} ${units[unit]}`;
}

/** '42 秒', '3 分钟', '2 小时 1 分钟': rounded up, at least 1 秒. */
export function duration(seconds: number): string {
  const whole = Math.max(1, Math.ceil(seconds));
  if (whole < 60) return copy.time.seconds(whole);
  if (whole < 3600) return copy.time.minutes(Math.ceil(whole / 60));
  return copy.time.hours(Math.floor(whole / 3600), Math.floor(whole % 3600 / 60));
}

/** Where the panel shows a job: its login (③), choosing a container and package (③), its transfer (④), its import (⑤). */
export function stage(job: MigrationJob): 'login' | 'choose' | 'transfer' | 'import' {
  if (job.status === 'login') return 'login';
  if (job.status === 'ready') return 'choose';
  if (job.status === 'importable' || job.status === 'imported') return 'import';
  return 'transfer';
}

/** The statuses that change on their own: the panel reads them every second while it shows them. */
export function moving(status: JobStatus): boolean {
  return status === 'transferring' || status === 'reconnecting' || status === 'waiting-pump' || status === 'verifying';
}

/** The mac-local jobs the Mac app moves bytes for (MIGX-MAC/interface.md §3 pumpLocal); one already in place is not. */
export function pumpable(status: JobStatus): boolean {
  return status === 'transferring' || status === 'reconnecting' || status === 'waiting-pump';
}

/** A typed source address as the host takes it: no spaces, an IPv6 address without the brackets a URL puts around it. */
export function sourceAddress(typed: string): string {
  const address = typed.trim();
  return /^\[[^\]]*\]$/.test(address) ? address.slice(1, -1) : address;
}

/** An SSH source's name in the job (`user@host`), within the host's 255 characters. */
export function sshLabel(user: string, host: string): string {
  return `${user}@${host}`.slice(0, 255);
}

/**
 * The mac-local job a create made although its answer never came (the main process gives up after 30 s while the host
 * hashes a package already in place, MIGX-SVC handoff U10): the newest of the host's jobs (listed newest first) with the
 * same workspace and source that moves or is ready to import.
 */
export function madeJob(jobs: readonly MigrationJob[], input: { workspace: string; source: MacLocalSource }): MigrationJob | undefined {
  const { container, path } = input.source;
  return jobs.find(row => row.source.kind === 'mac-local' && row.workspace.path === input.workspace && row.source.path === path
    && (row.source.container ?? '') === (container ?? '') && (pumpable(row.status) || row.status === 'verifying' || row.status === 'importable'));
}

/** The jobs the host deletes (DELETE /api/migrations/<id>): none that holds a transfer or waits for a login. */
export function removable(status: JobStatus): boolean {
  return status === 'importable' || status === 'imported' || status === 'canceled' || status === 'failed' || status === 'needs-auth';
}

/** The ④ line: how the bytes travel, or what happened to them. */
export function transferLine(job: MigrationJob): string {
  const progress = job.progress;
  switch (job.status) {
    case 'reconnecting':
      if (job.transport === 'samehost') return copy.transfer.sameHostRestart;
      return progress && typeof progress.retryIn === 'number'
        ? copy.transfer.reconnecting(Math.max(1, Math.ceil(progress.retryIn)), bytes(progress.received), Math.max(1, progress.attempt))
        : copy.transfer.stalled;
    case 'verifying': return copy.transfer.verifying;
    case 'waiting-pump': return copy.transfer.waitingPump;
    case 'needs-auth': return copy.transfer.needsAuth;
    case 'failed':
      return job.error?.code === 'sha-mismatch' ? copy.transfer.shaMismatch : copy.transfer.failed(job.error?.message ?? copy.status.failed);
    case 'canceled': return job.keyRemoved ? copy.transfer.canceled : `${copy.transfer.canceled}${copy.transfer.keyLeft}`;
    case 'importable':
    case 'imported': return copy.transfer.done;
    default:
      if (job.error?.code === 'source-changed') return copy.transfer.sourceChanged;
      if (job.source.kind === 'mac-local') return copy.transfer.macLocal;
      if (job.transport === 'samehost') return copy.transfer.sameHost;
      return job.fallbackReason ? copy.transfer.fallback(job.fallbackReason) : copy.transfer.stream;
  }
}

/** The host the refusal came from (`name`) and the source machine the job logs in to. */
export type FailureContext = { name: string; address?: string; port?: number };

/** A refusal in the design's words for its code (§8), else the host's own sentence. */
export function failureText(error: unknown, at: FailureContext): string {
  if (!(error instanceof MigrationError)) return error instanceof Error ? error.message : String(error);
  switch (error.code) {
    // The host words each refused login itself (a wrong password, a key not installed yet, a key refused after the login).
    case 'auth-failed': return typeof error.body.error === 'string' && error.body.error ? error.body.error : copy.source.passwordWrong;
    case 'unreachable':
    case 'timeout':
      // A 502 is the source machine the host could not reach; no answer at all is the host itself.
      if (error.status === 502) return at.address ? copy.source.unreachable(at.address, at.port ?? 22) : error.message;
      return copy.failure.unreachable(at.name);
    case 'key-rejected': return copy.failure.keyRejected(at.name);
    case 'docker-denied': return copy.source.dockerDenied;
    case 'docker-absent': return copy.source.dockerAbsent;
    case 'container-stopped': return copy.source.containerStopped;
    case 'not-package': return copy.source.notPackage;
    case 'kit-missing': return copy.export.missing;
    case 'busy': return copy.transfer.busy;
    case 'no-space': {
      const { needed, free } = error.body;
      return typeof needed === 'number' && typeof free === 'number' ? copy.target.noSpace(bytes(needed), bytes(free)) : error.message;
    }
    default: return error.message;
  }
}

/**
 * 「把导出工具装进这个容器」's refusal: a host without the route (dev.29's station answers an unknown path with a bare 404;
 * every refusal of the route itself names its code), a stopped container, the install script's own failure (it points
 * to ①'s download); anything else as failureText.
 */
export function kitFailureText(error: unknown, at: FailureContext): string {
  if (error instanceof MigrationError) {
    if (error.status === 404 && !error.code) return copy.kit.unsupported(at.name);
    if (error.code === 'container-stopped') return copy.kit.stopped;
    if (error.code === 'install-failed') return copy.kit.failed(error.message);
  }
  return failureText(error, at);
}

export type HistoryHost = { key: string; name: string };
export type HistoryRead<H extends HistoryHost> = { host: H; jobs?: MigrationJob[]; error?: string };

/** Every host's jobs in one list, newest first, and the hosts that could not be read. */
export function mergeHistory<H extends HistoryHost>(reads: readonly HistoryRead<H>[]) {
  const rows = reads.flatMap(read => (read.jobs ?? []).map(job => ({ host: read.host, job })));
  rows.sort((a, b) => b.job.createdAt - a.job.createdAt);
  return { rows, unreachable: reads.filter(read => !read.jobs).map(read => read.host.name) };
}
