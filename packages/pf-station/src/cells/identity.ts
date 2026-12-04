// identity.ts — a Cell's identity domain at assembly and at run time (polyforge#286 dev.29 E5). Go: main.go cellConfig
// (:455-511, the machine id, the identity check and the effective connection — the rest of cellConfig is E6's
// assembly) and lifecycle.go recordIdentity.

import type { CellCore } from './core.ts';

/** The identity half of a Cell's assembly (Go cellBuildInput + the cellConfig fields it reads). */
export interface CellIdentityInput {
  profile: string;
  /** the Cell's state dir (cells/<profile>) */
  dataDir: string;
  /** the server the Cell will use (the file's, or the default Cell's --server flag) */
  server: string;
  /** the file's api_key, or the default Cell's --api-key flag when flagAPIKey is set */
  apiKey: string;
  /** the default Cell's explicit --api-key launch flag ("" = none; a named Cell never has one) */
  flagAPIKey: string;
  /** the machine id seed: [daemon] machine_id, the default Cell's flag, else the hostname default (+ "-<profile>") */
  seed: string;
  /** the seed came from the operator (flag or [daemon] machine_id), not the hostname default */
  explicit: boolean;
}

/** What the identity half decides (Go cfg.MachineID, APIKey, PendingAPIKey, FileAPIKey). */
export interface CellIdentityResult {
  machineID: string;
  apiKey: string;
  pendingAPIKey: string;
  fileAPIKey: string;
}

/**
 * Go cellConfig :470-511: mkdir the state dir, resolve the daemon id, refuse another identity domain (identityMismatch,
 * thrown as an Error with Go's text), then the effective connection: the persisted record wins over the file (a
 * differing file key becomes fileAPIKey for adoptFileKey); a file without api_key deletes the record; a first start
 * persists the file's key.
 */
export async function assembleCellIdentity(input: CellIdentityInput): Promise<CellIdentityResult> {
  void input;
  throw new Error('unimplemented: assembleCellIdentity');
}

/** Go recordIdentity: records the server (and the Hub user once known); answers a user mismatch ("" = consistent). */
export async function recordIdentity(core: CellCore, user: string): Promise<string> {
  void core, user;
  throw new Error('unimplemented: recordIdentity');
}

/** Go cells.go:342-343 / lifecycle.go:335-336: after a Cell reached its serving point. */
export async function cellStarted(core: CellCore): Promise<void> {
  void core;
  throw new Error('unimplemented: cellStarted');
}
