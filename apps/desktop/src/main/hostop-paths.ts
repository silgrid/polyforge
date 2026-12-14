import { posix } from 'node:path';
import { releaseVersion } from '../../../../packages/contract/src/index.ts';
import { isHostOpId } from '@polyforge/host';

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

export function checkHostOpId(value: string): void {
  if (!isHostOpId(value)) throw new Error('invalid host-op id');
}
