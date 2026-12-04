// lifecycle.ts — Cells added, repaired and reloaded at runtime (polyforge#286 dev.29 E5). Go:
// internal/polyforge/daemon/lifecycle.go (applyProfile, removeLocked, verifyKeyRoute's half) and cells.go
// machineIDConflict. The config files are the truth: the writer (C4's cell ops, the workstation service) writes the
// Cell file under the cross-process write lock (pf-core config F16), then asks the Host to apply it. Not ported:
// PATCH/DELETE /profiles (TS-SPLIT §9.1 R-1/R-3) and cleanup (Y4); a removal stays reachable as a reload of a profile
// whose file is gone.

import type { cli } from '@polyforge/pf-core/contract';
import type { CellRegistry } from './registry.ts';

/** Go machineIDConflict: why a Cell sharing its machine id is invalid. */
export function machineIDConflict(profile: string, id: string, holders: readonly string[]): string {
  void profile, id, holders;
  throw new Error('unimplemented: machineIDConflict');
}

/**
 * Go applyProfile: re-reads one profile's file and makes the registry match it — an absent Cell is added, an invalid
 * or removed one repaired, a serving one reloaded in place (same identity only), a gone file removes. PfError on
 * refusal; the registry keeps what it served.
 */
export async function applyProfile(reg: CellRegistry, profile: string): Promise<cli.ConfigReloadResponse> {
  void reg, profile;
  throw new Error('unimplemented: applyProfile');
}

/** Go removeLocked: stops a Cell that holds no work and keeps its state dir (the caller holds reg.lifeLock). */
export async function removeLocked(reg: CellRegistry, profile: string): Promise<void> {
  void reg, profile;
  throw new Error('unimplemented: removeLocked');
}

/** Go verifyKeyRoute's half: the identity check of a candidate api_key against one serving Cell; nothing changes. */
export async function verifyCellKey(reg: CellRegistry, profile: string, apiKey: string): Promise<cli.KeyVerifyResponse> {
  void reg, profile, apiKey;
  throw new Error('unimplemented: verifyCellKey');
}
