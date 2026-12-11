// 设置 › 主机 › 健康检查 and 开发环境 › 系统软件包 as the page reads them: GET/POST /api/host/health (workstation/service/
// host-health.ts: the last check, pf --json doctor's report with its rows' items, the download origins, the state volume's
// disk, the container network and the host's umask; 清理 is a check with one of doctor's prunes) and GET/POST
// /api/host/system-packages (system-packages.ts: the list, dpkg's verdict, the running or last job). The shapes are
// those routes' answers, kept in step by the tests on each side (client/test/health-rows.test.ts and the two specs).
import { hostJson } from '../host-login.ts';
import { object } from '../../shared/wire.ts';

export type DoctorStatus = 'pass' | 'fail' | 'warn' | 'skip';
/** One part of a doctor row (pf doctor --json `items`): a tool it probed or resolved. */
export type DoctorItem = { subject?: string; name: string; status: 'pass' | 'fail' | 'warn'; detail?: string; hint?: string };
export type DoctorRow = { name: string; status: DoctorStatus; detail: string; cell?: string; items?: DoctorItem[] };
export type DoctorHarness = { found: boolean; version?: string; min_version?: string; version_error?: string };
export type HealthReport = { ok: boolean; checks: DoctorRow[]; harnesses?: Record<string, DoctorHarness> };
export type OriginId = 'ubuntu' | 'npm' | 'github' | 'channel';
export type HealthOrigin = { id: OriginId; host: string; ok: boolean; message?: string };
export type PruneTarget = 'scratch' | 'capsules' | 'rebuildables';
/** Native report disks omit mount paths. */
export type HealthDisk = { path?: string; totalBytes: number; usedBytes: number; availableBytes: number };
const activeStates = ['active', 'inactive', 'failed', 'transitioning', 'not-found', 'unknown'] as const;
export type UnitHealth = { active: typeof activeStates[number]; enabled: boolean | null };
export type NativeServices = { aihub: UnitHealth; station: UnitHealth; hold: boolean | null; unfinished: boolean | null };
const tailscaleStates = ['missing', 'unavailable', 'signed-out', 'not-running', 'no-certificate',
  'serve-unavailable', 'serve-not-ready', 'serving'] as const;
export type TailscaleHealth = typeof tailscaleStates[number];
/** The harnesses' Node (harnesses.ts nodeView): PATH's node and npm, and what each installed harness asks for. */
export type HarnessNodeHealth = { node?: string; version?: string; npm?: string; error?: string;
  requirements: { harness: 'pi' | 'claude'; range: string; ok?: boolean }[] };
/** The container network's one try (container-network.ts): the row as the host judged it. */
export type ContainerNetwork = { status: 'pass' | 'warn' | 'fail'; summary: string; command?: string; detail?: string };
export type HealthRun = {
  id: string; state: 'running' | 'done' | 'failed' | 'cancelled'; startedAt: string; elapsedMs: number;
  /** 清理: the doctor prune this check ran. */
  prune?: PruneTarget;
  doctor?: HealthReport; origins?: HealthOrigin[]; disk?: HealthDisk; containerNetwork?: ContainerNetwork;
  native?: true; services?: NativeServices; tailscale?: TailscaleHealth; installDisk?: HealthDisk;
  /** The host's umask, four octal digits (host-health.ts). */
  umask?: string;
  harnessNode?: HarnessNodeHealth;
  error?: string; detail?: string;
};

/** `source`: the default list, the owner's list or a repository's declaration (`repos` the declaring ones). */
export type PackageRow = { name: string; installed: boolean; version?: string; source: 'default' | 'list' | 'repo'; repos?: string[] };
export type SystemPackagesJob = {
  id: string; action: 'install' | 'reinstall'; names: string[]; trigger: 'page' | 'start'; step: 'configure' | 'update' | 'install';
  state: 'running' | 'done' | 'failed' | 'cancelled'; elapsedMs: number; error?: string; detail?: string; log: string[];
};
export type SystemPackagesView = {
  support: 'ok' | 'not-root' | 'unsupported'; reason?: string; message?: string; auto: boolean; mirror: 'china' | 'official';
  packages: PackageRow[]; missing: string[]; queryError?: string;
  /** Each enabled workspace's repository that declares systemPackages, or why it could not be read. */
  declared?: ({ repo: string; names: string[] } | { repo: string; error: string })[];
  /** gh, the default list's one install outside apt. */
  gh?: { ready: boolean; error?: string };
  /** 「组件未装好」: the default list's apt part the container lacks (the host's engine waits for it). */
  components?: { missing: string[]; message: string };
  /** 清单外的包: what a terminal or an agent installed with apt and the list lacks (root hosts). */
  unlisted?: string[];
  startup?: { state: 'waiting' | 'checking' | 'running' | 'done' | 'failed' | 'skipped'; reason?: string; message?: string };
  job?: SystemPackagesJob;
};
export type SystemPackagesRequest = { action: 'install' | 'adopt'; names: string[] } | { action: 'reinstall' } | { action: 'forget'; name: string }
  | { action: 'auto'; on: boolean } | { action: 'mirror'; mirror: 'china' | 'official' } | { action: 'cancel' };
export type HealthRequest = { action: 'run' | 'cancel' } | { action: 'prune'; target: PruneTarget };

export const healthPath = '/api/host/health';
export const systemPackagesPath = '/api/host/system-packages';
/** The names the host accepts (system-packages.ts packageNamePattern). */
export const packageNamePattern = /^[a-z0-9][a-z0-9+.-]{1,63}$/;

const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const statuses = new Set(['pass', 'fail', 'warn', 'skip']);
const runStates = new Set(['running', 'done', 'failed', 'cancelled']);
const origins = new Set(['ubuntu', 'npm', 'github', 'channel']);
const itemStatuses = new Set(['pass', 'fail', 'warn']);
const pruneTargets = new Set(['scratch', 'capsules', 'rebuildables']);
const count = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const optional = (doc: Record<string, unknown>, ...keys: string[]) =>
  Object.fromEntries(keys.flatMap(key => text(doc[key]) ? [[key, doc[key]]] : []));

function reportOf(value: unknown): HealthReport | undefined {
  const doc = object(value);
  if (!doc || typeof doc.ok !== 'boolean' || !Array.isArray(doc.checks)) return;
  const checks = doc.checks.flatMap(item => {
    const row = object(item);
    if (!row || !text(row.name) || !statuses.has(row.status as string) || typeof row.detail !== 'string') return [];
    const items = Array.isArray(row.items) ? row.items.flatMap(entry => {
      const part = object(entry);
      return part && text(part.name) && itemStatuses.has(part.status as string)
        ? [{ ...optional(part, 'subject'), name: part.name, status: part.status as DoctorItem['status'], ...optional(part, 'detail', 'hint') }] : [];
    }) : [];
    return [{ name: row.name, status: row.status as DoctorStatus, detail: row.detail, ...optional(row, 'cell'), ...(items.length ? { items } : {}) }];
  });
  const harnesses = object(doc.harnesses);
  const read = harnesses && Object.fromEntries(Object.entries(harnesses).flatMap(([name, value]) => {
    const harness = object(value);
    return harness && typeof harness.found === 'boolean'
      ? [[name, { found: harness.found, ...optional(harness, 'version', 'min_version', 'version_error') }]] : [];
  }));
  return { ok: doc.ok, checks, ...(read && Object.keys(read).length ? { harnesses: read } : {}) };
}

/** GET /api/host/health's answer: the last check, or undefined when there is none; throws when it is no answer. */
export function healthRunOf(value: unknown): HealthRun | undefined {
  const doc = object(value);
  if (!doc) throw new Error('主机返回了无效的健康检查结果。');
  if (doc.run === undefined) return;
  const run = object(doc.run);
  if (!run || !text(run.id) || !runStates.has(run.state as string) || !text(run.startedAt) || typeof run.elapsedMs !== 'number') {
    throw new Error('主机返回了无效的健康检查结果。');
  }
  const doctor = reportOf(run.doctor);
  const found = Array.isArray(run.origins) ? run.origins.flatMap(item => {
    const origin = object(item);
    return origin && origins.has(origin.id as string) && text(origin.host) && typeof origin.ok === 'boolean'
      ? [{ id: origin.id as OriginId, host: origin.host, ok: origin.ok, ...optional(origin, 'message') }] : [];
  }) : undefined;
  const native = run.native === true;
  const disk = diskOf(run.disk, native);
  const installDisk = native ? diskOf(run.installDisk, true) : undefined;
  const services = native ? servicesOf(run.services) : undefined;
  const tailscale = native ? tailscaleStates.find(state => state === run.tailscale) : undefined;
  const network = object(run.containerNetwork);
  return { id: run.id, state: run.state as HealthRun['state'], startedAt: run.startedAt, elapsedMs: run.elapsedMs,
    ...(native ? { native: true } : {}), ...(services ? { services } : {}), ...(tailscale ? { tailscale } : {}),
    ...(!native && pruneTargets.has(run.prune as string) ? { prune: run.prune as PruneTarget } : {}),
    ...(doctor ? { doctor } : {}), ...(found ? { origins: found } : {}),
    ...(disk ? { disk } : {}), ...(installDisk ? { installDisk } : {}),
    ...(!native && network && itemStatuses.has(network.status as string) && text(network.summary)
      ? { containerNetwork: { status: network.status as ContainerNetwork['status'], summary: network.summary, ...optional(network, 'command', 'detail') } }
      : {}),
    ...(typeof run.umask === 'string' && /^[0-7]{4}$/.test(run.umask) ? { umask: run.umask } : {}),
    ...(harnessNodeOf(run.harnessNode) ?? {}),
    ...optional(run, 'error', 'detail') };
}

function diskOf(value: unknown, native: boolean): HealthDisk | undefined {
  const disk = object(value);
  if (!disk || !count(disk.totalBytes) || !count(disk.usedBytes) || !count(disk.availableBytes) || (!native && !text(disk.path))) return;
  return { totalBytes: disk.totalBytes, usedBytes: disk.usedBytes, availableBytes: disk.availableBytes,
    ...(!native && text(disk.path) ? { path: disk.path } : {}) };
}

function servicesOf(value: unknown): NativeServices | undefined {
  const doc = object(value);
  const flag = (item: unknown): item is boolean | null => typeof item === 'boolean' || item === null;
  const unit = (item: unknown): UnitHealth | undefined => {
    const read = object(item);
    const active = activeStates.find(state => state === read?.active);
    if (active && flag(read?.enabled)) return { active, enabled: read.enabled };
  };
  const aihub = unit(doc?.aihub), station = unit(doc?.station);
  if (doc && aihub && station && flag(doc.hold) && flag(doc.unfinished)) return { aihub, station, hold: doc.hold, unfinished: doc.unfinished };
}

function harnessNodeOf(value: unknown): { harnessNode: HarnessNodeHealth } | undefined {
  const doc = object(value);
  if (!doc || !Array.isArray(doc.requirements)) return;
  const requirements = doc.requirements.flatMap(item => {
    const entry = object(item);
    return entry && (entry.harness === 'pi' || entry.harness === 'claude') && text(entry.range)
      ? [{ harness: entry.harness as 'pi' | 'claude', range: entry.range, ...(typeof entry.ok === 'boolean' ? { ok: entry.ok } : {}) }] : [];
  });
  return { harnessNode: { ...optional(doc, 'node', 'version', 'npm', 'error'), requirements } };
}

function jobOf(value: unknown): SystemPackagesJob | undefined {
  const job = object(value);
  if (!job || !text(job.id) || (job.action !== 'install' && job.action !== 'reinstall') || !Array.isArray(job.names) ||
      (job.trigger !== 'page' && job.trigger !== 'start') || !['configure', 'update', 'install'].includes(job.step as string) ||
      !runStates.has(job.state as string) || typeof job.elapsedMs !== 'number') return;
  return { id: job.id, action: job.action, names: job.names.filter(text), trigger: job.trigger, step: job.step as SystemPackagesJob['step'],
    state: job.state as SystemPackagesJob['state'], elapsedMs: job.elapsedMs, ...optional(job, 'error', 'detail'),
    log: Array.isArray(job.log) ? job.log.filter((line): line is string => typeof line === 'string') : [] };
}

/** GET /api/host/system-packages's answer, field by field; throws when it is not one. */
export function systemPackagesOf(value: unknown): SystemPackagesView {
  const doc = object(value);
  if (!doc || !['ok', 'not-root', 'unsupported'].includes(doc.support as string) || typeof doc.auto !== 'boolean' ||
      (doc.mirror !== 'china' && doc.mirror !== 'official') || !Array.isArray(doc.packages) || !Array.isArray(doc.missing)) {
    throw new Error('主机返回了无效的系统软件包状态。');
  }
  const packages = doc.packages.flatMap(item => {
    const row = object(item);
    const source = row?.source === 'default' || row?.source === 'repo' ? row.source : 'list';
    const repos = Array.isArray(row?.repos) ? row.repos.filter(text) : [];
    return row && text(row.name) && typeof row.installed === 'boolean'
      ? [{ name: row.name, installed: row.installed, ...optional(row, 'version'), source, ...(repos.length ? { repos } : {}) } as PackageRow] : [];
  });
  const declared = Array.isArray(doc.declared) ? doc.declared.flatMap((item): NonNullable<SystemPackagesView['declared']> => {
    const entry = object(item);
    if (!entry || !text(entry.repo)) return [];
    if (text(entry.error)) return [{ repo: entry.repo, error: entry.error }];
    return Array.isArray(entry.names) ? [{ repo: entry.repo, names: entry.names.filter(text) }] : [];
  }) : [];
  const gh = object(doc.gh);
  const components = object(doc.components);
  const job = jobOf(doc.job);
  const pending = object(doc.startup);
  const startup = pending && ['waiting', 'checking', 'running', 'done', 'failed', 'skipped'].includes(pending.state as string)
    ? { state: pending.state as NonNullable<SystemPackagesView['startup']>['state'], ...optional(pending, 'reason', 'message') } : undefined;
  const unlisted = Array.isArray(doc.unlisted) ? doc.unlisted.filter(text) : [];
  return { support: doc.support as SystemPackagesView['support'], ...optional(doc, 'reason', 'message', 'queryError'), auto: doc.auto,
    mirror: doc.mirror, packages, missing: doc.missing.filter(text), ...(unlisted.length ? { unlisted } : {}),
    ...(declared.length ? { declared } : {}),
    ...(gh && typeof gh.ready === 'boolean' ? { gh: { ready: gh.ready, ...optional(gh, 'error') } } : {}),
    ...(components && Array.isArray(components.missing) && text(components.message)
      ? { components: { missing: components.missing.filter(text), message: components.message } } : {}),
    ...(startup ? { startup } : {}), ...(job ? { job } : {}) };
}

export async function healthCall(body?: HealthRequest, signal?: AbortSignal): Promise<HealthRun | undefined> {
  return healthRunOf(await hostJson(healthPath, body ? { method: 'POST', body, signal } : { signal }));
}

export async function systemPackagesCall(body?: SystemPackagesRequest, signal?: AbortSignal): Promise<SystemPackagesView> {
  return systemPackagesOf(await hostJson(systemPackagesPath, body ? { method: 'POST', body, signal } : { signal }));
}
