import { hubNamePattern, projectNamePattern } from '@polyforge/contract';
export { object as record } from '@polyforge/contract';
import { pfStatus, type PfRefusal } from '@polyforge/contract/host';
import { GoRawJSON, PfError } from '@polyforge/kernel';
import type { DefaultHub } from '../host-aihub.ts';
import type { OpContext } from '../verbs/admin/ops.ts';

export type Data = Record<string, unknown>;
export type ReadInput = { verify(): void; profile?: string | null };
export type WriteInput = { verify(): void; body: Data };
export type Accounts = {
  pf: {
    hub<T>(op: string, at: { profile: string; cwd: string }, run: (ctx: OpContext) => Promise<T>, options: { timeoutMs: number }): Promise<T>;
  };
  registry(): Promise<Data>;
  cwd: string;
  builtin?: () => Promise<DefaultHub>;
};

export function rejected(result: PfRefusal, detail: string, options: { write: boolean; extra: Data; status?: number }) {
  return failure(options.status ?? pfStatus(result), detail, {
    ...options.extra, ...(result.code && { code: result.code }),
    ...(options.write && { ok: false, outcome: result.declined ? 'refused' : 'unknown' }),
  });
}

export function failure(status: number, detail: string, extra?: Data) {
  return new PfError(`HTTP-${status}`, detail, extra && new GoRawJSON(JSON.stringify(extra)));
}

export function isProfile(value: unknown): value is string {
  return typeof value === 'string' && hubNamePattern.test(value);
}

export function isProject(value: unknown): value is string {
  return typeof value === 'string' && projectNamePattern.test(value);
}

export function profileOf(input: ReadInput) {
  if (!isProfile(input.profile)) throw failure(400, '请指定有效的 AIHub。');
  return input.profile;
}
