import { failure, PfError } from '@polyforge/kernel';

export type Data = Record<string, unknown>;

export function refused(status: number, detail: string): PfError {
  return failure(status, detail, { ok: false, outcome: 'refused' });
}
