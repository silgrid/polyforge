// Why a saved remote host is offline: pure mappings from the answers the probes and sign-ins already give, so the
// judgments can be tested without a network.
import { clientMinVersion, compareHostVersions, isRecord, parseHostVersion } from '@polyforge/contract';
import type { WorkstationOfflineReason, WorkstationStatus } from '@polyforge/ui/kit/browser';
import type { WorkstationFailureCode } from '../shared/client-app-bridge.ts';

/** `pinned`: the row pins the host's own certificate, so a TLS failure means the host now serves a different one. Codes the
 * reason lines say nothing about keep the plain offline badge. */
export function offlineReasonOf(code: WorkstationFailureCode, pinned: boolean): WorkstationOfflineReason | undefined {
  if (code === 'unreachable' || code === 'timeout' || code === 'not-workstation') return 'unreachable';
  if (code === 'tls') return pinned ? 'cert-mismatch' : 'cert-untrusted';
  if ((code as string) === 'https-required') return 'https-required';
  return undefined;
}

/** A failed probe that named another reason or status keeps it. */
export function connectionReportAfterProbe(reachable: boolean, current?: { status: WorkstationStatus; reason?: WorkstationOfflineReason }):
  { status: WorkstationStatus; reason: WorkstationOfflineReason } | undefined {
  if (reachable) return undefined;
  if (current && (current.status !== 'offline' || current.reason !== undefined && current.reason !== 'unreachable')) return undefined;
  return { status: 'offline', reason: 'disconnected' };
}

/** 404: the host declares nothing this client could work with. Any other answer, such as a restarting host's passing 502,
 * is no verdict on its version. */
export function versionAnswerOf(status: number): 'body' | 'invalid' | 'none' {
  if (status === 200) return 'body';
  if (status === 404) return 'invalid';
  return 'none';
}

/** Before each caller maps it to its own policy (open warns, connect refuses). */
export type VersionAnswer =
  | { kind: 'declaration'; info: unknown }
  | { kind: 'unparsed' }
  | { kind: 'missing-endpoint' }
  | { kind: 'unauthorized' }
  | { kind: 'unavailable'; status: number };

export function classifyVersionAnswer(status: number, body: string): VersionAnswer {
  const means = versionAnswerOf(status);
  if (means === 'invalid') return { kind: 'missing-endpoint' };
  if (means === 'none') return status === 401 ? { kind: 'unauthorized' } : { kind: 'unavailable', status };
  try { return { kind: 'declaration', info: JSON.parse(body) as unknown }; } catch { return { kind: 'unparsed' }; }
}

/** Undefined when the host opens. */
export type HostVersionIssue =
  | { issue: 'invalid' }
  | { issue: 'client-outdated'; need: string }
  | { issue: 'host-outdated'; need: string };

/** By the native connect's rules (native-remote.ts checkCompatibility). `need`: the version the sentence names. */
export function hostVersionIssue(info: unknown, clientVersion: string, minHost: string): HostVersionIssue | undefined {
  if (!isRecord(info) || typeof info.version !== 'string' || !parseHostVersion(info.version) ||
      typeof info.minClient !== 'string' || !parseHostVersion(info.minClient)) return { issue: 'invalid' };
  if (compareHostVersions(clientMinVersion(clientVersion), clientMinVersion(info.minClient)) < 0) return { issue: 'client-outdated', need: info.minClient };
  if (compareHostVersions(clientMinVersion(info.version), clientMinVersion(minHost)) < 0) return { issue: 'host-outdated', need: minHost };
  return undefined;
}
