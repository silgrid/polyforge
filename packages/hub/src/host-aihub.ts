import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AihubAdmin, AihubState, DefaultHubIdentity } from '@polyforge/contract';
import type { ConfigFile } from '@polyforge/settings';
import { record } from './service/accounts.ts';
import { line } from '@polyforge/kernel';
import { userIdPattern } from './projects.ts';

// The host's built-in AIHub as the station sees it: [hub.default] (a native hostop writes the loopback server it
// chose, http://127.0.0.1:<port>) and <state>/aihub/state.json, the record the host's AIHub operations write with its
// identity; this station only reads that file. Starting, stopping, restoring and clearing the built-in AIHub are host
// operations outside the station.
//
// The default Cell's identity (defaultHubIdentity) is shared by settings-service.ts, projects.ts and workspaces.ts:
// `builtin` the built-in AIHub (state.json records its identity and the default Cell still names the built-in address),
// `placeholder` pf's unset default (no identity, no key, localhost:8420: nothing listens there), `foreign` a default
// Cell the owner pointed at another AIHub by hand (shown as before).

/** <state>/aihub/state.json as this station reads it: the built-in AIHub's switch and identity record. */
type BuiltinRecord = { enabled: boolean; identity?: AihubAdmin & { createdAt?: string } };
/** The default Cell as projects.ts and workspaces.ts see it: its identity and, for the built-in AIHub, its state. */
export type DefaultHub = { identity?: DefaultHubIdentity; state: AihubState | 'unknown' | 'unsupported' };

const maxRecordBytes = 64 * 1024;
const cacheMs = 1_000;

function adminOf(value: unknown): AihubAdmin | undefined {
  const doc = record(value);
  const userId = doc?.userId;
  const displayName = line(doc?.displayName, 128);
  if (typeof userId !== 'string' || !userIdPattern.test(userId) || !displayName) return;
  const login = line(doc?.login, 64);
  return { userId, displayName, ...(login ? { login } : {}) };
}

/** <state>/aihub/state.json, read only; undefined when absent or unreadable. */
export function readBuiltinRecord(state: string | undefined): BuiltinRecord | undefined {
  if (!state) return;
  let raw: Buffer;
  try {
    raw = readFileSync(join(state, 'aihub', 'state.json'));
  } catch {
    return;
  }
  if (raw.length > maxRecordBytes) return;
  try {
    const doc = record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)));
    if (!doc) return;
    const admin = adminOf(doc.identity);
    const createdAt = line(record(doc.identity)?.createdAt, 64);
    return { enabled: doc.enabled === true, ...(admin ? { identity: { ...admin, ...(createdAt ? { createdAt } : {}) } } : {}) };
  } catch {
    return;
  }
}

/** Whether a Cell server is the built-in AIHub's address: a loopback host name on the port the host's launcher named
 * (PF_STATION_AIHUB_PORT, 8420 when unset). A native host's hostop writes `http://127.0.0.1:<port>`; pf's unset default
 * names `http://localhost:8420`, which the unset port keeps matching. */
export function isBuiltinServer(server: string): boolean {
  try {
    const url = new URL(server);
    return url.protocol === 'http:' &&
      (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]') &&
      Number(url.port) === Number(process.env.PF_STATION_AIHUB_PORT ?? '8420') && url.pathname === '/' &&
      !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}

export function defaultHubFacts(file: ConfigFile, registryServer?: string): { apiKey?: boolean; server?: string } {
  try {
    const hub = file.runtime().hub.default;
    const server = hub?.server ?? registryServer;
    return { apiKey: Boolean(hub?.api_key), ...(server ? { server } : {}) };
  } catch {
    return registryServer ? { server: registryServer } : {};
  }
}

/**
 * The default Cell's identity: `builtin` when state.json records the built-in AIHub's identity and the Cell still names
 * the built-in address; `placeholder` when nothing is recorded, the Cell file sets no key and names the built-in
 * address (or nothing); `foreign` otherwise. Undefined when there is no evidence either way (no record and pf did
 * not report the key).
 */
export function defaultHubIdentity(record: BuiltinRecord | undefined, { apiKey, server }: { apiKey?: boolean; server?: string }):
  DefaultHubIdentity | undefined {
  const local = server === undefined || isBuiltinServer(server);
  if (record?.identity) return local ? 'builtin' : 'foreign';
  if (!local || apiKey === true) return 'foreign';
  return apiKey === false ? 'placeholder' : undefined;
}

/**
 * The default Cell for the project and workspace routes: its identity from state.json and pf, shared for a second. The
 * station runs no built-in AIHub of its own, so its state is never known here (`unsupported`).
 */
export function createHostAihub({ state, file }: { state: string; file: ConfigFile }) {
  let identityRead: { at: number; value: Promise<DefaultHubIdentity | undefined> } | undefined;

  function identity(): Promise<DefaultHubIdentity | undefined> {
    if (identityRead && performance.now() - identityRead.at < cacheMs) return identityRead.value;
    const value = Promise.resolve(defaultHubIdentity(readBuiltinRecord(state), defaultHubFacts(file)));
    identityRead = { at: performance.now(), value };
    return value;
  }

  async function defaultHub(): Promise<DefaultHub> {
    const found = await identity();
    return { ...(found ? { identity: found } : {}), state: 'unsupported' };
  }

  return { defaultHub };
}
