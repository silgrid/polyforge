import { randomBytes, type KeyObject } from 'node:crypto';
import { constants as fsc } from 'node:fs';
import { link, open, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { writeAsync } from '@polyforge/kernel';
import { normalizeServer } from '@polyforge/settings';
import { byteText, diagnosticString } from '@polyforge/kernel';
import { answerStrings } from '@polyforge/contract/host';
import { privateKeyFromSeed, publicKeyRaw } from '../machinesign/index.ts';

export const IdentityFile = 'identity.json';
export const EffectiveFile = 'effective-connection.json';
export const DaemonIDFile = 'daemon-id';
export const MachineKeyFile = 'machine-key';

export interface HubIdentity {
  server: string;
  user: string;
}

export interface EffectiveConnection {
  apiKey: string;
  pendingServer?: string;
}

const storedText = (raw: Uint8Array) => byteText(raw).replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');

async function readIfExists(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function readFields<K extends string>(raw: Uint8Array, keys: readonly K[]) {
  try {
    return answerStrings(JSON.parse(byteText(raw)), keys, '');
  } catch {
    return null;
  }
}

export async function readIdentity(dir: string): Promise<HubIdentity | null> {
  let raw: Buffer;
  try {
    raw = await readFile(join(dir, IdentityFile));
  } catch {
    return null;
  }
  const id = readFields(raw, ['server', 'user']);
  if (!id?.server) return null;
  return { server: id.server, user: id.user ?? '' };
}

export async function writeIdentity(dir: string, id: HubIdentity): Promise<void> {
  const text = JSON.stringify({ server: id.server, user: id.user || undefined }, null, 2) + '\n';
  await writeAsync(join(dir, IdentityFile), Buffer.from(text), 0o600);
}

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
  const q = diagnosticString(profile);
  return `profile ${q} belongs to the AIHub identity ${rec.server} (recorded in ${join(dir, IdentityFile)}); a different AIHub (${norm}) is another identity domain — create a new profile with another name instead of reusing ${q} (its state and history stay with the old identity)`;
}

export async function readEffective(dir: string): Promise<EffectiveConnection | null> {
  let raw: Buffer;
  try {
    raw = await readFile(join(dir, EffectiveFile));
  } catch {
    return null;
  }
  const e = readFields(raw, ['api_key', 'pending_server']);
  if (!e?.api_key) return null;
  return { apiKey: e.api_key, ...(e.pending_server && { pendingServer: e.pending_server }) };
}

export async function writeEffective(dir: string, e: EffectiveConnection): Promise<void> {
  const text = JSON.stringify({ api_key: e.apiKey, pending_server: e.pendingServer || undefined }) + '\n';
  await writeAsync(join(dir, EffectiveFile), Buffer.from(text), 0o600);
}

export async function removeEffective(dir: string): Promise<void> {
  await rm(join(dir, EffectiveFile), { force: true });
}

const machineIDAlphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';

export function defaultMachineID(): string {
  const bytes = randomBytes(12);
  let suffix = '';
  for (const byte of bytes) suffix += machineIDAlphabet[byte % machineIDAlphabet.length];
  return `m-${suffix}`;
}

export async function resolveDaemonID(dataDir: string, requested: string, explicit: boolean, generate?: () => string): Promise<string> {
  const path = join(dataDir, DaemonIDFile);
  const raw = await readIfExists(path);
  if (raw !== null) {
    const stored = storedText(raw);
    if (stored !== '') {
      if (explicit && requested !== stored) {
        throw new Error(
          `daemon id mismatch: ${path} records ${diagnosticString(stored)} but the flag/env asks for ${diagnosticString(requested)}; refusing to switch identity (remove the flag/env, or delete ${path} only if you really mean a new daemon)`,
        );
      }
      return stored;
    }
  }
  if (requested === '' && !explicit && generate) requested = generate();
  if (requested === '') throw new Error('daemon id is empty');
  try {
    await writeAsync(path, Buffer.from(requested + '\n'), 0o644);
  } catch (err) {
    throw new Error(`record daemon id: ${(err as Error).message}`, { cause: err });
  }
  return requested;
}

export interface MachineKey {
  key: KeyObject;
  publicKeyB64: string;
}

/** Created once and reused forever: a corrupt file must refuse the start, not be recreated. */
export async function loadOrCreateMachineKey(dataDir: string): Promise<MachineKey> {
  const path = join(dataDir, MachineKeyFile);
  let raw: Buffer | null;
  try {
    raw = await readIfExists(path);
  } catch (err) {
    throw new Error(`read machine key ${path}: ${(err as Error).message}`, { cause: err });
  }
  if (raw === null) return createMachineKey(dataDir, path, false);
  if (storedText(raw) === '') return createMachineKey(dataDir, path, true);
  return parseMachineKey(path, raw);
}

async function createMachineKey(dataDir: string, path: string, replaceEmpty: boolean): Promise<MachineKey> {
  const seed = randomBytes(32);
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

function parseMachineKey(path: string, raw: Uint8Array): MachineKey {
  const text = storedText(raw);
  if (!/^(?:[0-9a-fA-F]{2})*$/.test(text) || text.length !== 64) {
    throw new Error(`machine key ${path} is corrupt (want a 32-byte hex seed): fix or remove it deliberately — the daemon never regenerates an identity silently`);
  }
  return fromSeed(Buffer.from(text, 'hex'));
}

function fromSeed(seed: Uint8Array): MachineKey {
  const key = privateKeyFromSeed(seed);
  return { key, publicKeyB64: publicKeyRaw(key).toString('base64') };
}
