// identity.ts — a Cell's identity domain at assembly and at run time (polyforge#286 dev.29 E5). Go: main.go cellConfig
// (:455-511, the machine id, the identity check and the effective connection — the rest of cellConfig is E6's
// assembly) and lifecycle.go recordIdentity.

import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DefaultProfile, normalizeServer } from '@polyforge/pf-core/config';
import type { CellCore } from './core.ts';
import { adoptFileKey } from './drain.ts';
import { IdentityFile, identityMismatch, readEffective, readIdentity, removeEffective, resolveDaemonID, writeEffective, writeIdentity } from './files.ts';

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
  const { profile, dataDir, server, flagAPIKey, seed, explicit } = input;
  const named = profile !== DefaultProfile;
  await mkdir(dataDir, { recursive: true, mode: 0o755 });
  const machineID = await resolveDaemonID(dataDir, seed, explicit);
  // identity is stable at every assembly: another server than the recorded one is another identity domain
  const why = await identityMismatch(profile, dataDir, server);
  if (why !== '') throw new Error(why);
  let apiKey = input.apiKey;
  let pendingAPIKey = '';
  let fileAPIKey = '';
  if (named || flagAPIKey === '') {
    if (apiKey === '') {
      // the file holds no api_key: the persisted copy never stands in for it
      try {
        await removeEffective(dataDir);
      } catch (err) {
        throw new Error(`drop the effective connection of a Cell whose file has no api_key: ${(err as Error).message}`, { cause: err });
      }
    } else {
      const rec = await readEffective(dataDir);
      if (rec !== null) {
        if (apiKey !== rec.apiKey && apiKey !== rec.pendingAPIKey) fileAPIKey = apiKey;
        apiKey = rec.apiKey;
        pendingAPIKey = rec.pendingAPIKey;
      } else {
        try {
          await writeEffective(dataDir, { apiKey, pendingAPIKey: '' });
        } catch (err) {
          throw new Error(`persist the effective connection: ${(err as Error).message}`, { cause: err });
        }
      }
    }
  }
  return { machineID, apiKey, pendingAPIKey, fileAPIKey };
}

/** Go recordIdentity: records the server (and the Hub user once known); answers a user mismatch ("" = consistent). */
export async function recordIdentity(core: CellCore, user: string): Promise<string> {
  let server: string;
  try {
    server = normalizeServer(core.server);
  } catch {
    return '';
  }
  let cur = await readIdentity(core.dataDir);
  if (cur !== null && cur.user !== '' && user !== '' && user !== cur.user) {
    return `the AIHub answered this Cell's credential for user ${user}, but the Cell belongs to user ${cur.user} (recorded in ${join(core.dataDir, IdentityFile)}) — a Cell never changes its user in place; restore that user's api_key, or create a new profile for ${user}`;
  }
  if (cur !== null && (cur.user !== '' || user === '')) return '';
  cur ??= { server, user: '' };
  if (user !== '') cur.user = user;
  try {
    await writeIdentity(core.dataDir, cur);
  } catch {
    // Go ignores the write error: the next beat records it
  }
  return '';
}

/** Go cells.go:342-343 / lifecycle.go:335-336: after a Cell reached its serving point. */
export async function cellStarted(core: CellCore): Promise<void> {
  await recordIdentity(core, '');
  // Go `go d.adoptFileKey()`: the check runs on its own (one bounded heartbeat); its outcome is logged
  void adoptFileKey(core).catch((err: unknown) => core.ports.log(`daemon: Cell ${core.profile}: adopt the file api_key: ${(err as Error).message}`));
}
