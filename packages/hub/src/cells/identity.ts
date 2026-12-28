import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DefaultProfile, normalizeServer } from '@polyforge/settings';
import type { HubCore } from './core.ts';
import { adoptFileKey } from './drain.ts';
import { IdentityFile, defaultMachineID, identityMismatch, readEffective, readIdentity, removeEffective, resolveDaemonID, writeEffective, writeIdentity } from './files.ts';

export interface HubIdentityInput {
  profile: string;
  /** cells/<profile> */
  dataDir: string;
  /** the file's, or the default Cell's --server flag */
  server: string;
  /** the file's, or the default Cell's --api-key flag when flagAPIKey is set */
  apiKey: string;
  /** "" = none; a named Cell never has one */
  flagAPIKey: string;
  /** The persisted machine ID takes precedence over this seed. */
  seed: string;
  /** Distinguishes an operator setting from a generated hostname. */
  explicit: boolean;
}

export interface HubIdentityResult {
  /** the input's, or the recorded one while an address change drains */
  server: string;
  /** the AIHub address change (normalized) the Cell resumes draining ("" = none) */
  pendingServer: string;
  machineID: string;
  apiKey: string;
  fileAPIKey: string;
}

/**
 * Refuses another identity domain. The persisted connection wins over the file: a differing file key becomes
 * fileAPIKey, which adoptFileKey checks later. A file without api_key deletes the record.
 */
export async function assembleHubIdentity(input: HubIdentityInput): Promise<HubIdentityResult> {
  const { profile, dataDir, flagAPIKey, seed, explicit } = input;
  const named = profile !== DefaultProfile;
  await mkdir(dataDir, { recursive: true, mode: 0o755 });
  const machineID = await resolveDaemonID(dataDir, seed, explicit, defaultMachineID);
  const { server, pendingServer } = await resumeServerChange(dataDir, input.server);
  // another server than the recorded one is another identity domain
  const why = await identityMismatch(profile, dataDir, server);
  if (why !== '') throw new Error(why);
  let apiKey = input.apiKey;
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
        if (apiKey !== rec.apiKey) fileAPIKey = apiKey;
        apiKey = rec.apiKey;
      } else {
        try {
          await writeEffective(dataDir, { apiKey });
        } catch (err) {
          throw new Error(`persist the effective connection: ${(err as Error).message}`, { cause: err });
        }
      }
    }
  }
  return { server, pendingServer, machineID, apiKey, fileAPIKey };
}

/**
 * The file already on the new address while identity.json is not: the Cell starts on the recorded one and drains again.
 * Otherwise the leftover registration is cleared and the file is judged as usual.
 */
async function resumeServerChange(dataDir: string, fileServer: string): Promise<{ server: string; pendingServer: string }> {
  const rec = await readEffective(dataDir);
  const pending = rec?.pendingServer ?? '';
  if (rec === null || pending === '') return { server: fileServer, pendingServer: '' };
  let file = '';
  try {
    file = normalizeServer(fileServer);
  } catch {
    file = '';
  }
  const id = await readIdentity(dataDir);
  if (id !== null && file === pending && id.server !== pending) return { server: id.server, pendingServer: pending };
  try {
    await writeEffective(dataDir, { apiKey: rec.apiKey });
  } catch (err) {
    throw new Error(`clear the finished AIHub address change: ${(err as Error).message}`, { cause: err });
  }
  return { server: fileServer, pendingServer: '' };
}

/** Records the user once known; answers a user mismatch ("" = consistent). */
export async function recordIdentity(core: HubCore, user: string): Promise<string> {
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
    // a failed write is ignored: the next beat records it
  }
  return '';
}

export async function hubStarted(core: HubCore): Promise<void> {
  await recordIdentity(core, '');
  // the check is one bounded heartbeat: the start does not wait for it
  void adoptFileKey(core).catch((err: unknown) => core.ports.log(`daemon: Cell ${core.profile}: adopt the file api_key: ${(err as Error).message}`));
}
