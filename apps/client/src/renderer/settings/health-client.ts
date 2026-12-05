// 设置 › 主机 › 健康检查 and 开发环境 › 系统软件包 as the page reads them: GET/POST /api/host/health (workstation/service/
// host-health.ts: the last check, pf --json doctor's report and the download origins) and GET/POST
// /api/host/system-packages (system-packages.ts: the list, dpkg's verdict, the running or last job). The shapes are
// those routes' answers, kept in step by the tests on each side (client/test/health-rows.test.ts and the two specs).
import { hostJson } from '../host-login.ts';
import { object } from '../../shared/wire.ts';

export type DoctorStatus = 'pass' | 'fail' | 'warn' | 'skip';
export type DoctorRow = { name: string; status: DoctorStatus; detail: string; cell?: string };
export type DoctorHarness = { found: boolean; version?: string; min_version?: string; version_error?: string };
export type HealthReport = { ok: boolean; checks: DoctorRow[]; harnesses?: Record<string, DoctorHarness> };
export type OriginId = 'ubuntu' | 'npm' | 'github' | 'channel';
export type HealthOrigin = { id: OriginId; host: string; ok: boolean; message?: string };
export type HealthRun = {
  id: string; state: 'running' | 'done' | 'failed' | 'cancelled'; startedAt: string; elapsedMs: number;
  doctor?: HealthReport; origins?: HealthOrigin[]; error?: string; detail?: string;
};

export type PackageRow = { name: string; installed: boolean; version?: string };
export type SystemPackagesJob = {
  id: string; action: 'install' | 'reinstall'; names: string[]; trigger: 'page' | 'start'; step: 'configure' | 'update' | 'install';
  state: 'running' | 'done' | 'failed' | 'cancelled'; elapsedMs: number; error?: string; detail?: string; log: string[];
};
export type SystemPackagesView = {
  support: 'ok' | 'not-root' | 'unsupported'; reason?: string; message?: string; auto: boolean; mirror: 'china' | 'official';
  packages: PackageRow[]; missing: string[]; queryError?: string; job?: SystemPackagesJob;
};
export type SystemPackagesRequest = { action: 'install'; names: string[] } | { action: 'reinstall' } | { action: 'forget'; name: string }
  | { action: 'auto'; on: boolean } | { action: 'cancel' };

export const healthPath = '/api/host/health';
export const systemPackagesPath = '/api/host/system-packages';
/** The names the host accepts (system-packages.ts packageNamePattern). */
export const packageNamePattern = /^[a-z0-9][a-z0-9+.-]{1,63}$/;

const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const statuses = new Set(['pass', 'fail', 'warn', 'skip']);
const runStates = new Set(['running', 'done', 'failed', 'cancelled']);
const origins = new Set(['ubuntu', 'npm', 'github', 'channel']);
const optional = (doc: Record<string, unknown>, ...keys: string[]) =>
  Object.fromEntries(keys.flatMap(key => text(doc[key]) ? [[key, doc[key]]] : []));

function reportOf(value: unknown): HealthReport | undefined {
  const doc = object(value);
  if (!doc || typeof doc.ok !== 'boolean' || !Array.isArray(doc.checks)) return;
  const checks = doc.checks.flatMap(item => {
    const row = object(item);
    return row && text(row.name) && statuses.has(row.status as string) && typeof row.detail === 'string'
      ? [{ name: row.name, status: row.status as DoctorStatus, detail: row.detail, ...optional(row, 'cell') }] : [];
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
  return { id: run.id, state: run.state as HealthRun['state'], startedAt: run.startedAt, elapsedMs: run.elapsedMs,
    ...(doctor ? { doctor } : {}), ...(found ? { origins: found } : {}), ...optional(run, 'error', 'detail') };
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
    return row && text(row.name) && typeof row.installed === 'boolean'
      ? [{ name: row.name, installed: row.installed, ...optional(row, 'version') }] : [];
  });
  const job = jobOf(doc.job);
  return { support: doc.support as SystemPackagesView['support'], ...optional(doc, 'reason', 'message', 'queryError'), auto: doc.auto,
    mirror: doc.mirror, packages, missing: doc.missing.filter(text), ...(job ? { job } : {}) };
}

export async function healthCall(body?: { action: 'run' | 'cancel' }, signal?: AbortSignal): Promise<HealthRun | undefined> {
  return healthRunOf(await hostJson(healthPath, body ? { method: 'POST', body, signal } : { signal }));
}

export async function systemPackagesCall(body?: SystemPackagesRequest, signal?: AbortSignal): Promise<SystemPackagesView> {
  return systemPackagesOf(await hostJson(systemPackagesPath, body ? { method: 'POST', body, signal } : { signal }));
}
