import { constants, fstatSync, openSync, readFileSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import type { AihubAdmin, AihubState, DefaultHubIdentity } from '@polyforge/contract';
import type { ConfigFile } from '@polyforge/settings';
import { record } from './service/accounts.ts';

// The host's built-in AIHub as the station sees it: [hub.default] (server
// http://localhost:8420) and <state>/aihub/state.json, the record the host's AIHub operations write with its identity;
// this station only reads that file. Starting, stopping, restoring and clearing the built-in AIHub are host operations
// outside the station.
//
// The default Cell's identity (defaultHubIdentity) is shared by settings-service.ts, projects.ts and workspaces.ts:
// `builtin` the built-in AIHub (state.json records its identity and the default Cell still names localhost:8420),
// `placeholder` pf's unset default (no identity, no key, localhost:8420: nothing listens there), `foreign` a default Cell
// the owner pointed at another AIHub by hand (shown as before).

/** <state>/aihub/state.json as this station reads it: the built-in AIHub's switch and identity record. */
type BuiltinRecord = { enabled: boolean; identity?: AihubAdmin & { createdAt?: string } };
/** The default Cell as projects.ts and workspaces.ts see it: its identity and, for the built-in AIHub, its state. */
export type DefaultHub = { identity?: DefaultHubIdentity; state: AihubState | 'unknown' | 'unsupported' };

const userIdPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const maxRecordBytes = 64 * 1024;
const cacheMs = 1_000;

function line(value: unknown, max = 256): string | undefined {
  if (typeof value !== 'string' || value.length > max || /[\x00-\x1f\x7f]/.test(value) || !value.isWellFormed()) return;
  return value.trim() || undefined;
}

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
  let fd: number;
  try { fd = openSync(join(state, 'aihub', 'state.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch { return; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxRecordBytes) return;
    const doc = record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd))));
    if (!doc) return;
    const admin = adminOf(doc.identity);
    const createdAt = line(record(doc.identity)?.createdAt, 64);
    return { enabled: doc.enabled === true, ...(admin ? { identity: { ...admin, ...(createdAt ? { createdAt } : {}) } } : {}) };
  } catch { return; } finally { closeSync(fd); }
}

/** Whether a Cell server is the built-in AIHub's address (http://localhost:8420, with or without the root slash). */
export function isBuiltinServer(server: string): boolean {
  try {
    const url = new URL(server);
    return url.protocol === 'http:' && url.hostname === 'localhost' && url.port === '8420' && url.pathname === '/' &&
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
 * localhost:8420; `placeholder` when nothing is recorded, the Cell file sets no key and names localhost:8420 (or nothing);
 * `foreign` otherwise. Undefined when there is no evidence either way (no record and pf did not report the key).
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
