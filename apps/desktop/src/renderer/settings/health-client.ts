// 设置 › 主机 › 健康检查 as the page reads it: GET/POST /api/host/health (packages/host/src/host-health.ts: the last
// check, pf --json doctor's report with its rows' items, the host's services, Tailscale, the download origins, the
// state and install disks and the host's umask). The shapes are that route's answers, kept in step by the tests on each
// side (desktop/test/health-rows.test.ts and the spec).
import { hostJson } from '@polyforge/ui/kit/browser';
import { object } from '../../../../../packages/contract/src/index.ts';

export type DoctorStatus = 'pass' | 'fail' | 'warn' | 'skip';
/** One part of a doctor row (pf doctor --json `items`): a tool it probed or resolved. */
export type DoctorItem = { subject?: string; name: string; status: 'pass' | 'fail' | 'warn'; detail?: string; hint?: string };
export type DoctorRow = { name: string; status: DoctorStatus; detail: string; cell?: string; items?: DoctorItem[] };
export type DoctorHarness = { found: boolean; version?: string; min_version?: string; version_error?: string };
export type HealthReport = { ok: boolean; checks: DoctorRow[]; harnesses?: Record<string, DoctorHarness> };
export type OriginId = 'npm' | 'github';
export type HealthOrigin = { id: OriginId; host: string; ok: boolean; message?: string };
export type HealthDisk = { totalBytes: number; usedBytes: number; availableBytes: number };
const activeStates = ['active', 'inactive', 'failed', 'transitioning', 'not-found', 'unknown'] as const;
export type UnitHealth = { active: typeof activeStates[number]; enabled: boolean | null };
export type NativeServices = { aihub: UnitHealth; station: UnitHealth; hold: boolean | null; unfinished: boolean | null };
const tailscaleStates = ['missing', 'unavailable', 'signed-out', 'not-running', 'no-certificate',
  'serve-unavailable', 'serve-not-ready', 'serving'] as const;
export type TailscaleHealth = typeof tailscaleStates[number];
/** The harnesses' Node (harnesses.ts nodeView): PATH's node and npm, and what each installed harness asks for. */
export type HarnessNodeHealth = { node?: string; version?: string; npm?: string; error?: string;
  requirements: { harness: 'pi' | 'claude'; range: string; ok?: boolean }[] };
export type HealthRun = {
  id: string; state: 'running' | 'done' | 'failed' | 'cancelled'; startedAt: string; elapsedMs: number;
  doctor?: HealthReport; origins?: HealthOrigin[]; disk?: HealthDisk;
  services?: NativeServices; tailscale?: TailscaleHealth; installDisk?: HealthDisk;
  /** The host's umask, four octal digits (host-health.ts). */
  umask?: string;
  harnessNode?: HarnessNodeHealth;
  error?: string; detail?: string;
};

export type HealthRequest = { action: 'run' | 'cancel' };

export const healthPath = '/api/host/health';

const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const statuses = new Set(['pass', 'fail', 'warn', 'skip']);
const runStates = new Set(['running', 'done', 'failed', 'cancelled']);
const origins = new Set(['npm', 'github']);
const itemStatuses = new Set(['pass', 'fail', 'warn']);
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
  const disk = diskOf(run.disk);
  const installDisk = diskOf(run.installDisk);
  const services = servicesOf(run.services);
  const tailscale = tailscaleStates.find(state => state === run.tailscale);
  return { id: run.id, state: run.state as HealthRun['state'], startedAt: run.startedAt, elapsedMs: run.elapsedMs,
    ...(services ? { services } : {}), ...(tailscale ? { tailscale } : {}),
    ...(doctor ? { doctor } : {}), ...(found ? { origins: found } : {}),
    ...(disk ? { disk } : {}), ...(installDisk ? { installDisk } : {}),
    ...(typeof run.umask === 'string' && /^[0-7]{4}$/.test(run.umask) ? { umask: run.umask } : {}),
    ...(harnessNodeOf(run.harnessNode) ?? {}),
    ...optional(run, 'error', 'detail') };
}

function diskOf(value: unknown): HealthDisk | undefined {
  const disk = object(value);
  if (!disk || !count(disk.totalBytes) || !count(disk.usedBytes) || !count(disk.availableBytes)) return;
  return { totalBytes: disk.totalBytes, usedBytes: disk.usedBytes, availableBytes: disk.availableBytes };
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

export async function healthCall(body?: HealthRequest, signal?: AbortSignal): Promise<HealthRun | undefined> {
  return healthRunOf(await hostJson(healthPath, body ? { method: 'POST', body, signal } : { signal }));
}
