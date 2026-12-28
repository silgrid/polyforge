import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DefaultProfile, normalizeServer } from '@polyforge/settings';
import type { HubCore } from './core.ts';
import { adoptFileKey } from './drain.ts';
import { IdentityFile, defaultMachineID, identityMismatch, readEffective, readIdentity, removeEffective, resolveDaemonID, writeEffective, writeIdentity } from './files.ts';

export interface HubIdentityInput {
  profile: string;
  dataDir: string;
  server: string;
  apiKey: string;
  flagAPIKey: string;
  seed: string;
  explicit: boolean;
}

export interface HubIdentityResult {
  server: string;
  pendingServer: string;
  machineID: string;
  apiKey: string;
  fileAPIKey: string;
}

export async function assembleHubIdentity(input: HubIdentityInput): Promise<HubIdentityResult> {
  const { profile, dataDir, flagAPIKey, seed, explicit } = input;
  const named = profile !== DefaultProfile;
  await mkdir(dataDir, { recursive: true, mode: 0o755 });
  const machineID = await resolveDaemonID(dataDir, seed, explicit, defaultMachineID);
  const { server, pendingServer } = await resumeServerChange(dataDir, input.server);
  const why = await identityMismatch(profile, dataDir, server);
  if (why !== '') throw new Error(why);
  let apiKey = input.apiKey;
  let fileAPIKey = '';
  if (named || flagAPIKey === '') {
    if (apiKey === '') {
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
  } catch {}
  return '';
}

export async function hubStarted(core: HubCore): Promise<void> {
  await recordIdentity(core, '');
  void adoptFileKey(core).catch((err: unknown) => core.ports.log(`daemon: Cell ${core.profile}: adopt the file api_key: ${(err as Error).message}`));
}
