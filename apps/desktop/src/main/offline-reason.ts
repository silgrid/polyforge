// Why a saved remote host is offline, from the failure classifications the existing probes and sign-ins already
// make (remote-auth.ts ask/signIn, /api/version): pure mappings only, so the judgments can be tested without a
// network. No request shapes are added anywhere: every code here is one a flow already answers with.
import { clientMinVersion, compareHostVersions, isRecord, parseHostVersion } from '@polyforge/contract';
import type { WorkstationOfflineReason, WorkstationStatus } from '@polyforge/ui/kit/browser';
import type { WorkstationFailureCode } from '../shared/client-app-bridge.ts';

/**
 * A probe's or open attempt's failure code → why the row is offline. `pinned`: the row pins the host's own
 * certificate, so a TLS failure means the host now serves a different one. Codes the reason lines say nothing
 * about (rate-limited, load failures, a TLS failure without a pin) keep the plain offline badge.
 */
export function offlineReasonOf(code: WorkstationFailureCode, pinned: boolean): WorkstationOfflineReason | undefined {
  if (code === 'unreachable' || code === 'timeout' || code === 'not-workstation') return 'unreachable';
  if (code === 'tls') return pinned ? 'cert-mismatch' : 'cert-untrusted';
  if ((code as string) === 'https-required') return 'https-required';
  return undefined;
}

/** After a connection-bar report went down: only an unreachable or unexplained failed probe becomes `disconnected`;
 * a probe that named another reason or status keeps it. A reachable probe leaves the row alone. */
export function connectionReportAfterProbe(reachable: boolean, current?: { status: WorkstationStatus; reason?: WorkstationOfflineReason }):
  { status: WorkstationStatus; reason: WorkstationOfflineReason } | undefined {
  if (reachable) return undefined;
  if (current && (current.status !== 'offline' || current.reason !== undefined && current.reason !== 'unreachable')) return undefined;
  return { status: 'offline', reason: 'disconnected' };
}

/** What the HTTP status of a /api/version answer is: the body carries the declaration to judge; the endpoint is
 * missing, so the host declares nothing this client could work with; or no answer — a restarting host's passing
 * 502 — which is not a verdict on the host's version. */
export function versionAnswerOf(status: number): 'body' | 'invalid' | 'none' {
  if (status === 200) return 'body';
  if (status === 404) return 'invalid';
  return 'none';
}

/** The parsed /api/version answer before each caller maps it to its own policy (open warns, connect refuses). */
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

/** What of a host's /api/version declaration this client cannot work with; undefined when the host opens. */
export type HostVersionIssue =
  | { issue: 'invalid' }
  | { issue: 'client-outdated'; need: string }
  | { issue: 'host-outdated'; need: string };

/**
 * The declaration by the native connect's rules (native-remote.ts checkCompatibility): an unusable declaration, a
 * `minClient` newer than this build, or a host version older than the least one this client takes (`need`: the
 * version the sentence names).
 */
export function hostVersionIssue(info: unknown, clientVersion: string, minHost: string): HostVersionIssue | undefined {
  if (!isRecord(info) || typeof info.version !== 'string' || !parseHostVersion(info.version) ||
      typeof info.minClient !== 'string' || !parseHostVersion(info.minClient)) return { issue: 'invalid' };
  if (compareHostVersions(clientMinVersion(clientVersion), clientMinVersion(info.minClient)) < 0) return { issue: 'client-outdated', need: info.minClient };
  if (compareHostVersions(clientMinVersion(info.version), clientMinVersion(minHost)) < 0) return { issue: 'host-outdated', need: minHost };
  return undefined;
}
