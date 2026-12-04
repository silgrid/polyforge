// forge.ts — the production driver.Forge (polyforge#245; polyforge#286 dev.29 E4). Go:
// internal/polyforge/daemon/forge.go. It answers the station's own command environment for git and gh, and takes a
// step's single-dispatch merge lock through the landing-lease manager (landing.ts): the same server key and the same
// before-merge check as the lanes' declared interval (decided Q4).
//
// Reach: station code only — the drivers this station runs call it in-process through the driver config's forge; no
// route serves it. The command environment is the station's own (the machine's gh account), never a step's.

import type { driver } from '@polyforge/pf-engine/seams';
import type { LeaseHub, Leases } from './landing.ts';

/** One work item's forge binding (Go cellForge{d, wi, capsuleDir}). */
export interface ForgeBinding {
  /** Go d.commandEnv(): the station's git/gh environment (E6) */
  commandEnv(): string[];
  /** Go d.leases (intervalLeasesOf of the Cell's manager) */
  leases: Leases;
  wi: string;
  capsuleDir: string;
}

/**
 * Go cellForge — port factory: commandEnv is the station's; lockRepo takes the repository's landing lease for one
 * dispatch, keyed by the CLAIM REPO NAME the merge-lock key (a normalized origin identity) resolves to.
 */
export function cellForge(b: ForgeBinding): driver.Forge {
  void b;
  throw new Error('unimplemented: cellForge');
}

/**
 * Go claimRepoName: the claim repo whose clone carries the key's origin; a key no clone matches falls back to its
 * last path element without ".git".
 */
export async function claimRepoName(capsuleDir: string, key: string): Promise<string> {
  void capsuleDir, key;
  throw new Error('unimplemented: claimRepoName');
}

/** Go claimRepoNames (forge.go): the capsule's task repo names (capsule.json); [] when unreadable. */
export async function claimRepoNames(capsuleDir: string): Promise<string[]> {
  void capsuleDir;
  throw new Error('unimplemented: claimRepoNames');
}

/** Go repoOriginURL: the origin remote of a claim repo's clone ("" when unreadable). */
export async function repoOriginURL(capsuleDir: string, name: string): Promise<string> {
  void capsuleDir, name;
  throw new Error('unimplemented: repoOriginURL');
}

/**
 * Go originIdentity: a URL or an SCP-style remote to `host/path` (no scheme, user, port, trailing `/` or `.git`,
 * lower-cased); a local path to the path cleaned.
 */
export function originIdentity(raw: string): string {
  void raw;
  throw new Error('unimplemented: originIdentity');
}

/** Go leaseHubOf: the lease face of the Cell's hub when it is the production aihub client, else null. */
export function leaseHubOf(hub: unknown): LeaseHub | null {
  void hub;
  throw new Error('unimplemented: leaseHubOf');
}
