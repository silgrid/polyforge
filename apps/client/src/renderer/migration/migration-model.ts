// The 「数据迁移」 panel's pure rules: sizes and times in people's words, which step a job is at, whether the panel
// polls it, the ④ line for each status, a refusal's sentence by its code, and the history merged across hosts.
import { MIGRATION_COPY as copy } from '../../shared/migration-copy.ts';
import { formatBytes } from '../format.ts';
import { MigrationError } from './migration-api.ts';
import type { JobStatus, MigrationJob, MacLocalSource, MigrationPackage } from './migration-api.ts';

/**
 * A package as the list shows it: every place one sha256 was found (`path` the first, the one a transfer takes), where it
 * was exported (none without a readable manifest), and whether this host imported it.
 */
export type PackageRow = {
  path: string; paths: string[]; size: number; mtime: number; sha256?: string;
  workspace?: string; environment?: string; createdAt?: number; test?: string; imported: boolean;
};

const millis = (value: number | string | undefined) => typeof value === 'number' ? value : value === undefined ? undefined : Date.parse(value);

/**
 * The packages found, one row per sha256 (a package without its .sha256 cannot be matched, so each copy is a row), newest
 * export first; those a test run made apart, so they never pass for the owner's data.
 */
export function packageRows(found: readonly MigrationPackage[], imported: readonly string[]): { rows: PackageRow[]; tests: PackageRow[] } {
  const done = new Set(imported);
  const bySha = new Map<string, PackageRow>();
  const all: PackageRow[] = [];
  for (const item of found) {
    const known = item.sha256 ? bySha.get(item.sha256) : undefined;
    if (known) {
      known.paths.push(item.path);
      continue;
    }
    const summary = item.manifest;
    const created = millis(summary?.createdAt);
    const environment = summary?.environment;
    const row: PackageRow = {
      path: item.path, paths: [item.path], size: item.size, mtime: millis(item.mtime) ?? 0,
      ...(item.sha256 && { sha256: item.sha256 }),
      ...(summary?.workspace && { workspace: summary.workspace.split('/').filter(Boolean).at(-1) ?? summary.workspace }),
      ...(environment && { environment: copy.source.environments[environment] ?? environment }),
      ...(created !== undefined && !Number.isNaN(created) && { createdAt: created }),
      ...(summary?.test && { test: summary.test }),
      imported: Boolean(item.sha256 && done.has(item.sha256)),
    };
    if (item.sha256) bySha.set(item.sha256, row);
    all.push(row);
  }
  const ordered = all.map((row, index) => ({ row, index }))
    .sort((a, b) => (b.row.createdAt ?? b.row.mtime) - (a.row.createdAt ?? a.row.mtime) || a.index - b.index).map(({ row }) => row);
  return { rows: ordered.filter(row => !row.test), tests: ordered.filter(row => row.test) };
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
        ? copy.transfer.reconnecting(Math.max(1, Math.ceil(progress.retryIn)), formatBytes(progress.received), Math.max(1, progress.attempt))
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
    case 'kit-missing': return copy.kit.missing;
    case 'busy': return copy.transfer.busy;
    case 'no-space': {
      const { needed, free } = error.body;
      return typeof needed === 'number' && typeof free === 'number' ? copy.target.noSpace(formatBytes(needed), formatBytes(free)) : error.message;
    }
    default: return error.message;
  }
}

/**
 * The export tool's install refused: a host without the route (dev.29's station answers an unknown path with a bare 404;
 * every refusal of the route itself names its code) or, for the machine itself (`machine`), one of dev.30–dev.31 whose
 * route wants a container (400 for the missing field); a stopped container; the install script's own reason, as the
 * host or the Mac app words it. The page offers the manual download beside any of them. Anything else as failureText.
 */
export function kitFailureText(error: unknown, at: FailureContext, machine = false): string {
  if (error instanceof MigrationError) {
    if (error.status === 404 && !error.code) return copy.kit.unsupported(at.name);
    if (machine && error.status === 400 && error.code === 'invalid') return copy.kit.unsupported(at.name);
    if (error.code === 'container-stopped') return copy.kit.stopped;
    if (error.code === 'install-failed') return error.message;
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
