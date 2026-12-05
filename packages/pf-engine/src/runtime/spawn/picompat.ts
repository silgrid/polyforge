// picompat.ts — Go: internal/polyforge/runtime/picompat.go, the call side (polyforge#286 dev.29 D1c, TS-SPLIT F22;
// HX2 interface §3): the refused-pi-dispatch error and its stable classes. The self-check itself — the probe, its
// flight and cache, the extension-tree digest — is @polyforge/harness/picompat (cut-list M3); this file maps its
// verdict onto Go's error, whose text the driver records as the step failure.
//
// Not ported: the Go probe and cache (piVersion, piFlagsCheck, piCompatVerdictsCache, piCapabilityProbe — HX2),
// resetPiCompatCache (E-8).

import { PfError } from '@polyforge/pf-core/errors';
import type { PiCheckFailure } from '@polyforge/harness/picompat';

/** Go: PiDispatchReason — the stable class of one refused pi dispatch. */
export type PiDispatchReason = string;

export const PiReasonVersion: PiDispatchReason = 'pi_version';
/** Kept for the class set; the V self-check never produces it (HX2 §2). */
export const PiReasonFlag: PiDispatchReason = 'pi_flag';
export const PiReasonAPI: PiDispatchReason = 'pi_api';
export const PiReasonToolRegistration: PiDispatchReason = 'pi_tool_registration';
export const PiReasonTimeout: PiDispatchReason = 'pi_timeout';
export const PiReasonResources: PiDispatchReason = 'pi_resources';
export const PiReasonInvalidParam: PiDispatchReason = 'pi_subagents_invalid';

/** The facts of one refusal (Go PiDispatchError's fields). */
export interface PiDispatchFacts {
  kind: PiDispatchReason;
  /** Go Detail: the fixed human-readable reason. */
  detail: string;
  target?: string;
  version?: string;
  stage?: string;
  cause?: unknown;
}

/**
 * Go: PiDispatchError — one refused pi dispatch: no code; message (= PfError detail) "pi compatibility rejected
 * [<kind>]: <detail>", then " (target=…, version=…, stage=…)" naming the facts present. Never carries a provider
 * payload or a credential.
 */
export class PiDispatchError extends PfError {
  readonly kind: PiDispatchReason;
  /** Go's Detail field (PfError.detail holds the whole message). */
  readonly reasonDetail: string;
  readonly target: string;
  readonly version: string;
  readonly stage: string;

  constructor(f: PiDispatchFacts) {
    super('', piDispatchText(f), undefined, f.cause === undefined ? undefined : { cause: f.cause });
    this.name = 'PiDispatchError';
    this.kind = f.kind;
    this.reasonDetail = f.detail;
    this.target = f.target ?? '';
    this.version = f.version ?? '';
    this.stage = f.stage ?? '';
  }

  /** Go: Reason. */
  reason(): string {
    return this.kind;
  }
}

function piDispatchText(f: PiDispatchFacts): string {
  let text = `pi compatibility rejected [${f.kind}]: ${f.detail}`;
  const where: string[] = [];
  if (f.target) where.push('target=' + f.target);
  if (f.version) where.push('version=' + f.version);
  if (f.stage) where.push('stage=' + f.stage);
  if (where.length > 0) text += ' (' + where.join(', ') + ')';
  return text;
}

/** The refusal of a failed self-check verdict ({ reason, kind }) for the pi binary bin. */
export function piCheckRefusal(bin: string, verdict: { reason: string; kind: PiCheckFailure }): PiDispatchError {
  return new PiDispatchError({ kind: verdict.kind, detail: verdict.reason, target: bin, stage: checkStage[verdict.kind] });
}

/**
 * The Go stage each self-check failure class stood for (picompat.go, picompat_probe.go): the V self-check reports no
 * finer stage, so the class's own one is named.
 */
const checkStage: Readonly<Record<PiCheckFailure, string>> = {
  pi_resources: 'resources',
  pi_version: 'version',
  pi_api: 'capability',
  pi_tool_registration: 'tool-registration',
  pi_timeout: 'capability',
};
