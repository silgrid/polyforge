import { hubNamePattern, projectNamePattern } from '@polyforge/contract';
export { object as record } from '@polyforge/contract';
import { pfStatus, type PfRefusal } from '@polyforge/contract/host';
import { failure, PfError } from '@polyforge/kernel';
import type { DefaultHub } from '../host-aihub.ts';
import type { OpContext } from '../verbs/admin/ops.ts';

export const readTimeoutMs = 15_000;
export const writeTimeoutMs = 30_000;

export type Data = Record<string, unknown>;
export type Verify = () => void;
export type ReadInput = { verify: Verify; profile?: string | null };
export type WriteInput = { verify: Verify; body: Data };

export type DeleteRemoteResult<T> = { committed: boolean; declined?: boolean; project?: string; value: T };
export type DeleteProject = (<T>(
  profile: string,
  project: string,
  remote: () => Promise<DeleteRemoteResult<T>>,
  beforeRemote?: () => void,
) => Promise<T>) & { restored?(profile: string, project: string, id?: string): void };

export const refusedInput = (message: string) => failure(400, message, { ok: false, outcome: 'refused' });
export type Accounts = {
  pf: {
    hub<T>(op: string, at: { profile: string; cwd: string }, run: (ctx: OpContext) => Promise<T>, options: { timeoutMs: number }): Promise<T>;
  };
  registry(): Promise<Data>;
  cwd: string;
  builtin?: () => Promise<DefaultHub>;
  machineRemoved?: (profile: string) => void;
  deleteProject?: DeleteProject;
};

export function rejected(result: PfRefusal, detail: string, options: { write: boolean; extra: Data }) {
  return failure(pfStatus(result), detail, {
    ...options.extra, ...(result.code && { code: result.code }),
    ...(options.write && { ok: false, outcome: result.declined ? 'refused' : 'unknown' }),
  });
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
