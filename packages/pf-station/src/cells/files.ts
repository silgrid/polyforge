// files.ts — a Cell's state-dir files (polyforge#286 dev.29 E5). Go: internal/polyforge/daemon/lifecycle.go
// (identity.json: readIdentity/writeIdentity/identityMismatch), drain.go (effective-connection.json),
// identity.go (daemon-id: ResolveDaemonID), machinekey.go (machine-key) and machineface.go (machine-role.json,
// read only: its one writer, POST /machine/role, is cut-list D3). The bytes are Go's (gate G4: the frozen
// conformance/tables/e5-cell-xval-vectors.json, test/cells/xval.test.ts).

import { randomBytes, type KeyObject } from 'node:crypto';
import { constants as fsc } from 'node:fs';
import { link, open, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { writeAsync } from '@polyforge/pf-core/atomicfile';
import { normalizeServer } from '@polyforge/pf-core/config';
import * as gostd from '@polyforge/pf-core/gostd';
import { decode, go, marshal, marshalIndent, type GoType } from '@polyforge/pf-core/contract';
import { privateKeyFromSeed, publicKeyRaw } from '@polyforge/pf-core/machinesign';

/** Go identityFile: a Cell's AIHub identity domain, recorded in its state dir. */
export const IdentityFile = 'identity.json';
/** Go effectiveFile: the Cell's effective and pending credential (0600). */
export const EffectiveFile = 'effective-connection.json';
/** Go daemonIDFile: THE machine id once written. */
export const DaemonIDFile = 'daemon-id';
/** Go machineKeyFile: the hex Ed25519 seed. */
export const MachineKeyFile = 'machine-key';
/** Go chosenRoleFile: the operator's explicit machine role (read at start). */
export const ChosenRoleFile = 'machine-role.json';

/** Go cellIdentity. */
export interface CellIdentity {
  /** the normalized AIHub server */
  server: string;
  /** the Hub user the Cell's credential answers for ("" until the first heartbeat answered it; omitempty) */
  user: string;
}

/** Go effectiveConnection. */
export interface EffectiveConnection {
  /** the credential the Cell's runtime uses */
  apiKey: string;
  /** a verified same-identity rotation waiting for the Cell to go idle ("" = none; omitempty) */
  pendingAPIKey: string;
  /**
   * dev.31 ROTDRAIN: the Cell switched because the AIHub refused its old key, and the runtime's check of the held
   * records (reverifyHeld) has not finished yet (omitempty: absent when false, so an unmarked record keeps its bytes;
   * an older station's decoder ignores the field)
   */
  reverifyHeld?: boolean;
  /**
   * a verified change of the Cell's AIHub address (normalized) waiting for the Cell to go idle; registered before the
   * Cell's file names it, so a start finding the file on it resumes the drain instead of refusing the file (omitempty:
   * an older station's decoder ignores it and refuses the file's other server as another identity domain)
   */
  pendingServer?: string;
}

const identityType: GoType<{ server: string; user?: string }> = go.struct('daemon.cellIdentity', () => [
  go.field('server', go.string),
  go.field('user', go.string, 'omitempty'),
]);

const effectiveType: GoType<{ api_key: string; pending_api_key?: string; reverify_held?: boolean; pending_server?: string }> = go.struct('daemon.effectiveConnection', () => [
  go.field('api_key', go.string),
  go.field('pending_api_key', go.string, 'omitempty'),
  go.field('reverify_held', go.bool, 'omitempty'),
  go.field('pending_server', go.string, 'omitempty'),
]);

const chosenRoleType: GoType<{ role: string }> = go.struct('daemon.chosenRole', () => [go.field('role', go.string)]);

/** Go os.ReadFile: the bytes, or null when the file does not exist; other errors throw. */
async function readIfExists(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** Go json.Unmarshal into t: null when the bytes do not decode. */
function decodeOrNull<T>(t: GoType<T>, raw: Uint8Array): T | null {
  try {
    return decode(t, gostd.decodeGoString(raw));
  } catch {
    return null;
  }
}

/** Go readIdentity: the identity recorded in dir (null: none, unreadable, or no server). */
export async function readIdentity(dir: string): Promise<CellIdentity | null> {
  let raw: Buffer;
  try {
    raw = await readFile(join(dir, IdentityFile));
  } catch {
    return null;
  }
  const id = decodeOrNull(identityType, raw);
  if (id === null || (id.server ?? '') === '') return null;
  return { server: id.server, user: id.user ?? '' };
}

/** Go writeIdentity: MarshalIndent("", "  ") + "\n", 0600, atomically (dir created 0755). */
export async function writeIdentity(dir: string, id: CellIdentity): Promise<void> {
  const text = marshalIndent(identityType, { server: id.server, user: id.user }, '', '  ') + '\n';
  await writeAsync(join(dir, IdentityFile), gostd.encodeGoString(text), 0o600);
}

/** Go identityMismatch: why a Cell file's server cannot take over a profile recording another identity ("" = it can). */
export async function identityMismatch(profile: string, dir: string, server: string): Promise<string> {
  const rec = await readIdentity(dir);
  if (rec === null) return '';
  let norm: string;
  try {
    norm = normalizeServer(server);
  } catch {
    return '';
  }
  if (norm === rec.server) return '';
  const q = gostd.goQuote(profile);
  return `profile ${q} belongs to the AIHub identity ${rec.server} (recorded in ${join(dir, IdentityFile)}); a different AIHub (${norm}) is another identity domain — create a new profile with another name instead of reusing ${q} (its state and history stay with the old identity)`;
}

/** Go readEffective: the persisted record (null: none, unreadable, or no api_key). */
export async function readEffective(dir: string): Promise<EffectiveConnection | null> {
  let raw: Buffer;
  try {
    raw = await readFile(join(dir, EffectiveFile));
  } catch {
    return null;
  }
  const e = decodeOrNull(effectiveType, raw);
  if (e === null || (e.api_key ?? '') === '') return null;
  return {
    apiKey: e.api_key,
    pendingAPIKey: e.pending_api_key ?? '',
    ...(e.reverify_held === true && { reverifyHeld: true }),
    ...((e.pending_server ?? '') !== '' && { pendingServer: e.pending_server }),
  };
}

/** Go writeEffective: json.Marshal + "\n", 0600, atomically (dir created 0755). */
export async function writeEffective(dir: string, e: EffectiveConnection): Promise<void> {
  const text = marshal(effectiveType, { api_key: e.apiKey, pending_api_key: e.pendingAPIKey, reverify_held: e.reverifyHeld === true, pending_server: e.pendingServer ?? '' }) + '\n';
  await writeAsync(join(dir, EffectiveFile), gostd.encodeGoString(text), 0o600);
}

/** Go removal of the record (main.go cellConfig: a Cell file without api_key); absent is no error. */
export async function removeEffective(dir: string): Promise<void> {
  await rm(join(dir, EffectiveFile), { force: true });
}

/**
 * Go ResolveDaemonID: <dataDir>/daemon-id holds THE id once written; requested is the flag/config/default value,
 * explicit whether the operator supplied it. Throws Go's texts (mismatch, empty, record failure).
 */
export async function resolveDaemonID(dataDir: string, requested: string, explicit: boolean): Promise<string> {
  const path = join(dataDir, DaemonIDFile);
  const raw = await readIfExists(path);
  if (raw !== null) {
    const stored = gostd.trimSpace(gostd.decodeGoString(raw));
    if (stored !== '') {
      if (explicit && requested !== stored) {
        throw new Error(
          `daemon id mismatch: ${path} records ${gostd.goQuote(stored)} but the flag/env asks for ${gostd.goQuote(requested)}; refusing to switch identity (remove the flag/env, or delete ${path} only if you really mean a new daemon)`,
        );
      }
      return stored;
    }
  }
  if (requested === '') throw new Error('daemon id is empty');
  try {
    await writeAsync(path, gostd.encodeGoString(requested + '\n'), 0o644);
  } catch (err) {
    throw new Error(`record daemon id: ${(err as Error).message}`, { cause: err });
  }
  return requested;
}

/** A Cell's machine identity: the Ed25519 key and its base64 public half. */
export interface MachineKey {
  key: KeyObject;
  publicKeyB64: string;
}

/**
 * Go loadOrCreateMachineKey: <dataDir>/machine-key (hex seed + "\n", 0600) created once atomically (temp + fsync +
 * link + dir fsync) and reused forever; corrupt refuses the start, empty is recreated.
 */
export async function loadOrCreateMachineKey(dataDir: string): Promise<MachineKey> {
  const path = join(dataDir, MachineKeyFile);
  let raw: Buffer | null;
  try {
    raw = await readIfExists(path);
  } catch (err) {
    throw new Error(`read machine key ${path}: ${(err as Error).message}`, { cause: err });
  }
  if (raw === null) return createMachineKey(dataDir, path, false);
  if (gostd.trimSpace(gostd.decodeGoString(raw)) === '') return createMachineKey(dataDir, path, true);
  return parseMachineKey(path, raw);
}

/** Go createMachineKey: a temp file written, fsynced and linked into place (never over a key), then the dir fsynced. */
async function createMachineKey(dataDir: string, path: string, replaceEmpty: boolean): Promise<MachineKey> {
  const seed = randomBytes(32);
  // Go os.CreateTemp(dataDir, ".machine-key.tmp-*"): a fresh name, O_EXCL, 0600 from the start
  const tmp = join(dataDir, `.${MachineKeyFile}.tmp-${randomBytes(6).readUIntBE(0, 6)}`);
  try {
    const fh = await open(tmp, fsc.O_RDWR | fsc.O_CREAT | fsc.O_EXCL, 0o600);
    try {
      await fh.chmod(0o600);
      await fh.writeFile(seed.toString('hex') + '\n');
      await fh.sync();
    } finally {
      await fh.close();
    }
    if (replaceEmpty) await rm(path, { force: true });
    try {
      await link(tmp, path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw new Error(`install machine key ${path}: ${(err as Error).message}`, { cause: err });
      // another start won the create race: read its key
      return parseMachineKey(path, await readFile(path));
    }
    const dh = await open(dataDir, fsc.O_RDONLY);
    try {
      await dh.sync();
    } catch (err) {
      throw new Error(`sync data dir ${dataDir}: ${(err as Error).message}`, { cause: err });
    } finally {
      await dh.close();
    }
    return fromSeed(seed);
  } finally {
    await rm(tmp, { force: true });
  }
}

/** Go parseMachineKey. */
function parseMachineKey(path: string, raw: Uint8Array): MachineKey {
  const text = gostd.trimSpace(gostd.decodeGoString(raw));
  if (!/^(?:[0-9a-fA-F]{2})*$/.test(text) || text.length !== 64) {
    throw new Error(`machine key ${path} is corrupt (want a 32-byte hex seed): fix or remove it deliberately — the daemon never regenerates an identity silently`);
  }
  return fromSeed(Buffer.from(text, 'hex'));
}

/** Go privateFromSeed. */
function fromSeed(seed: Uint8Array): MachineKey {
  const key = privateKeyFromSeed(seed);
  return { key, publicKeyB64: publicKeyRaw(key).toString('base64') };
}

/** Go readChosenRole: the persisted explicit role ("" = none or unreadable). */
export async function readChosenRole(dataDir: string): Promise<string> {
  let raw: Buffer;
  try {
    raw = await readFile(join(dataDir, ChosenRoleFile));
  } catch {
    return '';
  }
  const doc = decodeOrNull(chosenRoleType, raw);
  if (doc === null || (doc.role !== 'interactive' && doc.role !== 'runner')) return '';
  return doc.role;
}
