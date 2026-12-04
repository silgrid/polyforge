// files.ts — a Cell's state-dir files (polyforge#286 dev.29 E5). Go: internal/polyforge/daemon/lifecycle.go
// (identity.json: readIdentity/writeIdentity/identityMismatch), drain.go (effective-connection.json),
// identity.go (daemon-id: ResolveDaemonID), machinekey.go (machine-key) and machineface.go (machine-role.json,
// read only: its one writer, POST /machine/role, is cut-list D3). The bytes are Go's (gate G4: conformance/go/e5xval).

import type { KeyObject } from 'node:crypto';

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
}

/** Go readIdentity: the identity recorded in dir (null: none, unreadable, or no server). */
export async function readIdentity(dir: string): Promise<CellIdentity | null> {
  void dir;
  throw new Error('unimplemented: readIdentity');
}

/** Go writeIdentity: MarshalIndent("", "  ") + "\n", 0600, atomically (dir created 0755). */
export async function writeIdentity(dir: string, id: CellIdentity): Promise<void> {
  void dir, id;
  throw new Error('unimplemented: writeIdentity');
}

/** Go identityMismatch: why a Cell file's server cannot take over a profile recording another identity ("" = it can). */
export async function identityMismatch(profile: string, dir: string, server: string): Promise<string> {
  void profile, dir, server;
  throw new Error('unimplemented: identityMismatch');
}

/** Go readEffective: the persisted record (null: none, unreadable, or no api_key). */
export async function readEffective(dir: string): Promise<EffectiveConnection | null> {
  void dir;
  throw new Error('unimplemented: readEffective');
}

/** Go writeEffective: json.Marshal + "\n", 0600, atomically (dir created 0755). */
export async function writeEffective(dir: string, e: EffectiveConnection): Promise<void> {
  void dir, e;
  throw new Error('unimplemented: writeEffective');
}

/** Go removal of the record (main.go cellConfig: a Cell file without api_key); absent is no error. */
export async function removeEffective(dir: string): Promise<void> {
  void dir;
  throw new Error('unimplemented: removeEffective');
}

/**
 * Go ResolveDaemonID: <dataDir>/daemon-id holds THE id once written; requested is the flag/config/default value,
 * explicit whether the operator supplied it. Throws Go's texts (mismatch, empty, record failure).
 */
export async function resolveDaemonID(dataDir: string, requested: string, explicit: boolean): Promise<string> {
  void dataDir, requested, explicit;
  throw new Error('unimplemented: resolveDaemonID');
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
  void dataDir;
  throw new Error('unimplemented: loadOrCreateMachineKey');
}

/** Go readChosenRole: the persisted explicit role ("" = none or unreadable). */
export async function readChosenRole(dataDir: string): Promise<string> {
  void dataDir;
  throw new Error('unimplemented: readChosenRole');
}
