import { posix } from 'node:path';
import { releaseVersion } from '../../../../packages/contract/src/index.ts';

export function hostOpPath(path: string, label: string): string {
  if (typeof path !== 'string' || !path.startsWith('/') || /[\x00-\x1f\x7f]/.test(path) || path.split('/').includes('..')) {
    throw new Error(`invalid ${label}`);
  }
  const result = posix.normalize(path).replace(/\/$/, '');
  if (!result) throw new Error(`invalid ${label}`);
  return result;
}

export function isHostVersion(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && !/\s/.test(value) && releaseVersion.test(value);
}

export function isHostOpId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 96 && !/[^A-Za-z0-9_-]/.test(value);
}

export type HostOpSource = Readonly<{ type: 'channel' | 'dev'; sha256: string }>;

export function isHostOpSource(value: unknown): value is HostOpSource {
  if (!value || typeof value !== 'object') return false;
  const { type, sha256 } = value as Record<string, unknown>;
  return (type === 'channel' || type === 'dev') && typeof sha256 === 'string' && sha256.length === 64 && /^[0-9a-f]+$/.test(sha256);
}

export function checkHostOpId(value: string): void {
  if (!isHostOpId(value)) throw new Error('invalid host-op id');
}
