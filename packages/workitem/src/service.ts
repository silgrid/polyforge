import { GoRawJSON, PfError } from '@polyforge/kernel';
import type { QueueInput } from './verbs/queue/ops.ts';

export type Data = Record<string, unknown>;

export type ReadAt = { profile: string; cwd: string; timeoutMs: number; signal?: AbortSignal };
export interface WorkReads {
  queue(at: ReadAt, input: QueueInput): Promise<unknown>;
  show(at: ReadAt, ref: string): Promise<unknown>;
  status(at: ReadAt): Promise<unknown>;
  watch(at: ReadAt, wi: string): Promise<unknown>;
}

export function failure(status: number, message: string, extra?: Data) {
  return new PfError(`HTTP-${status}`, message, extra && new GoRawJSON(JSON.stringify(extra)));
}

export function refused(status: number, message: string) {
  return failure(status, message, { ok: false, outcome: 'refused' });
}
