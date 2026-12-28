import { readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { ServiceRecord } from '../supervisor.ts';
import type { HostOpOwner } from './platform.ts';

export const currentPath = (install: string) => join(install, 'current');
export const hostConfigPath = (hostDir: string) => join(hostDir, 'host.json');
export const supervisorPath = (hostDir: string) => join(hostDir, 'supervisor.json');

/** The release `current` points to, its name unchecked; undefined when nothing is installed. */
export function readCurrentRelease(install: string): string | undefined {
  try {
    const target = readlinkSync(currentPath(install));
    return target.startsWith('releases/') ? target.slice('releases/'.length) : undefined;
  } catch { return undefined; }
}

/** Its values unchecked; undefined when absent or unreadable. */
export function readHostConfig(hostDir: string): Record<string, unknown> | undefined {
  try { return JSON.parse(readFileSync(hostConfigPath(hostDir), 'utf8')) ?? undefined; } catch { return undefined; }
}

export type SupervisorRecord = HostOpOwner & { v: 1; startedAt: string; version: string; services: Record<string, ServiceRecord> };

const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const validPid = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const validService = (value: unknown): value is ServiceRecord => {
  const record = object(value);
  return !!record && validPid(record.pid) && typeof record.pidStart === 'string' && typeof record.startedAt === 'string';
};

/** A malformed or unreadable file reads as absent. */
export function readSupervisor(hostDir: string): SupervisorRecord | undefined {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(supervisorPath(hostDir), 'utf8')); } catch { return undefined; }
  const record = object(raw);
  if (!record || record.v !== 1 || !validPid(record.pid) || typeof record.pidStart !== 'string' ||
      typeof record.bootId !== 'string' || typeof record.startedAt !== 'string' || typeof record.version !== 'string') return undefined;
  const services: Record<string, ServiceRecord> = {};
  for (const [name, value] of Object.entries(object(record.services) ?? {})) {
    if (!validService(value)) return undefined;
    services[name] = value;
  }
  return { v: 1, pid: record.pid, pidStart: record.pidStart, bootId: record.bootId, startedAt: record.startedAt, version: record.version, services };
}
