import { failure as refused, PfError } from '@polyforge/kernel';
import { reasonCode } from '@polyforge/contract';
import type { AdmitResult } from './turns.ts';

export function refusal(error: unknown): never {
  if (error instanceof PfError || (error instanceof Error && error.name === 'AbortError')) throw error;
  throw new PfError('', error instanceof Error ? error.message : String(error));
}

export function admissionFailure(result: Extract<AdmitResult, { outcome: 'refused' }>): PfError {
  const status = result.status ?? 409;
  return refused(status, result.detail ?? result.reason, status >= 500 ? undefined : { accepted: false, reason: result.reason });
}

export function admissionDeferredFailure(result: Extract<AdmitResult, { outcome: 'deferred' }>): PfError {
  return refused(409, result.detail ?? result.reason, { accepted: false, reason: result.reason });
}

export function admissionDetail(error: unknown): { reason: string; detail: string; status: number } {
  if (error instanceof PfError) return { reason: reasonCode(error) ?? 'refused', detail: error.detail, status: error.httpStatus };
  return { reason: 'refused', detail: error instanceof Error ? error.message : String(error), status: 500 };
}
