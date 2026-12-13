import { GoRawJSON, PfError } from '@polyforge/kernel';

export type Data = Record<string, unknown>;

export function failure(status: number, detail: string, extra?: Data): PfError {
  return new PfError(`HTTP-${status}`, detail, extra && new GoRawJSON(JSON.stringify(extra)));
}

export function refused(status: number, detail: string): PfError {
  return failure(status, detail, { ok: false, outcome: 'refused' });
}
