// A Cell never changes identity in place: another AIHub or another Hub user's key is refused, and a key that cannot be
// verified is never taken. A same-user key rotation applies at once. No answer carries a key.
// An AIHub address change (the same AIHub reached another way) drains first: running capsules hold `<server>/git`
// remotes written at their claim. It is registered (pending_server) before the Cell's file names it, so a crash in
// between resumes the drain instead of refusing the file.

import { createHash } from 'node:crypto';
import { DefaultProfile, normalizeServer } from '@polyforge/settings';
import { connection } from '../config/connection.ts';
import { at as crashAt, PfError, errorText } from '@polyforge/kernel';
import { ERROR_CODES } from '../../../contract/index.ts';
import type { HubCore } from './core.ts';
import { readIdentity, writeEffective, writeIdentity } from './files.ts';
import { heartbeatRequest } from './heartbeat.ts';

/** How long a successful identity check of one credential stands. */
export const KeyCheckTTLMs = 60_000;

const probeTimeoutMs = 10_000;

export const KeyAppliedOutcome = 'applied: the Cell held no api_key; the verified key (same Hub user) is its credential now';

export const KeyRotatedOutcome = "applied: the verified api_key (same Hub user) is the Cell's credential now";

export const KeyRemovedOutcome =
  'pending restart: the file has no api_key — the Cell keeps its effective credential until the Host restarts; from then on it holds none and refuses AIHub business naming the missing key (set a key of the same Hub user to keep it serving)';

const conflict = (detail: string) => new PfError(ERROR_CODES.ErrDaemonConflict, detail);
const internal = (detail: string) => new PfError(ERROR_CODES.ErrDaemonInternal, detail);

export const ServerPendingOutcome =
  'pending: the AIHub address change (same AIHub, same Hub user) drains — new submits wait, the Host restarts the Cell on the new address by itself once idle';

/** "" = none */
export function pendingChange(core: HubCore): string {
  if (core.pendingServer !== '') return `AIHub address change to ${core.pendingServer} (same AIHub, same Hub user) waits for the Cell to go idle`;
  return '';
}

/** Null when new work is admitted. */
export function drainRefusal(core: HubCore): Error | null {
  const p = pendingChange(core);
  if (p !== '') {
    return conflict(
      'this Cell is draining for a pending connection rotation (' +
        p +
        '): new submits, automatic claims and task spawns are refused and nothing is queued — retry once the Cell switched; queries, answers, resume and cancel of existing work go on',
    );
  }
  return core.ports.hostPauseRefusal();
}

/**
 * The outcome to report, or a refusal. A verified key applies at once: every request is stamped per call, so nothing in
 * flight drains on the old one.
 */
export async function checkConnectionChange(core: HubCore, newServer: string, newKey: string): Promise<string> {
  let cur: string;
  try {
    cur = normalizeServer(core.server);
  } catch {
    return ''; // a Cell assembled without a server has no identity to keep
  }
  let next: string;
  try {
    next = normalizeServer(newServer);
  } catch (err) {
    throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'config reload: ' + errorText(err));
  }
  if (next !== cur) {
    throw conflict(
      `config reload: the server changed from ${cur} to ${next} — a Cell never changes its AIHub in place; create a new profile for the other AIHub (this Cell keeps serving ${cur}; nothing was applied)`,
    );
  }
  const effective = core.effectiveKey;
  if (newKey === '' && effective !== '') {
    // with no key in the file there is no other change to adopt
    return recordKeyRemoval(core, effective);
  }
  if (newKey === effective) {
    setConnNotice(core, ''); // the file agrees with the Cell again: an earlier notice is stale
    return '';
  }
  const { user, recorded, verr } = await keyUsers(core, newServer, newKey);
  if (verr !== null) {
    setConnNotice(core, "the file's api_key is not adopted: its identity could not be verified (" + errorText(verr) + ')');
    throw conflict(
      "config reload: the new api_key's identity could not be verified (" +
        errorText(verr) +
        ') — an unverified key is never taken for the same user; nothing was applied, retry once the Hub answers',
    );
  }
  if (recorded !== '' && user !== recorded) {
    setConnNotice(core, `the file's api_key is not adopted: it belongs to another Hub user (${user}, the Cell's is ${recorded}) — create a new profile for that user`);
    throw conflict(
      `config reload: the new api_key belongs to another Hub user (${user}, the Cell's is ${recorded}) — a Cell never changes its user in place; create a new profile for that user (nothing was applied)`,
    );
  }
  try {
    await persistConnection(core, newKey);
  } catch (err) {
    throw internal('config reload: persist the connection: ' + errorText(err));
  }
  core.ports.hub.setAPIKey(newKey);
  core.effectiveKey = newKey;
  core.connNotice = '';
  return effective === '' ? KeyAppliedOutcome : KeyRotatedOutcome;
}

/** Runs before checkConnectionChange. The outcome to report ("" = no change), or a refusal that changed nothing. */
export async function checkServerChange(core: HubCore, newServer: string, newKey: string): Promise<string> {
  let cur: string;
  try {
    cur = normalizeServer(core.server);
  } catch {
    return '';
  }
  let next: string;
  try {
    next = normalizeServer(newServer);
  } catch (err) {
    throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'config reload: ' + errorText(err));
  }
  const keyChanged = newKey !== '' && newKey !== core.effectiveKey;
  if (next === cur) {
    if (core.pendingServer === '') return ''; // a registration the file never followed is the next start's to clear
    // the file is back on the current address: the change is dropped
    if (core.serverSwitching) throw conflict(`config reload: this Cell is restarting on ${core.pendingServer}; reload once it serves there (nothing was applied)`);
    try {
      await persistConnection(core, core.effectiveKey, '');
    } catch (err) {
      throw internal('config reload: persist the dropped address change: ' + errorText(err));
    }
    core.pendingServer = '';
    return '';
  }
  if (next === core.pendingServer) {
    if (keyChanged) {
      throw conflict(`config reload: the api_key changed while the AIHub address change to ${next} drains — change the key once the Cell serves there (nothing was applied)`);
    }
    return '';
  }
  if (core.serverSwitching) throw conflict(`config reload: this Cell is restarting on ${core.pendingServer}; change its address once it serves there (nothing was applied)`);
  if (keyChanged) {
    throw conflict('config reload: the server and the api_key changed together — a Cell changes one at a time (nothing was applied)');
  }
  await verifyServerChange(core, next, 'config reload', cur);
  core.pendingServer = next;
  core.connNotice = '';
  try {
    await persistConnection(core, core.effectiveKey);
  } catch (err) {
    core.pendingServer = '';
    throw internal('config reload: persist the pending address change: ' + errorText(err));
  }
  return ServerPendingOutcome;
}

/** next is normalized and differs from the current address. Changes nothing. */
async function verifyServerChange(core: HubCore, next: string, what: string, cur: string): Promise<string> {
  if (core.profile === '' || core.profile === DefaultProfile) {
    throw conflict(
      `${what}: the server changed from ${cur} to ${next} — a Cell never changes its AIHub in place; create a new profile for the other AIHub (this Cell keeps serving ${cur}; nothing was applied)`,
    );
  }
  const holder = core.ports.serverHolder(next);
  if (holder !== '') {
    throw conflict(`${what}: Cell ${holder} already serves ${next} — two Cells never share one AIHub (nothing was applied)`);
  }
  const recorded = (await readIdentity(core.dataDir))?.user ?? '';
  if (recorded === '') {
    throw conflict(`${what}: this Cell's Hub user is not recorded yet (no heartbeat answered it) — retry once it has (nothing was applied)`);
  }
  if (core.effectiveKey === '') {
    throw conflict(`${what}: this Cell holds no api_key to verify the new address with (nothing was applied)`);
  }
  let user: string;
  try {
    user = meUser(await core.ports.newHub(next, core.effectiveKey, probeTimeoutMs).me());
  } catch (err) {
    throw conflict(
      `${what}: ${next} did not verify this Cell's api_key (${errorText(err)}) — a Cell moves only to an address that answers for its AIHub and Hub user; this Cell keeps serving ${cur} (nothing was applied)`,
    );
  }
  if (user !== recorded) {
    throw conflict(
      `${what}: ${next} answers this Cell's api_key for another Hub user (${user === '' ? 'none' : user}, the Cell's is ${recorded}) — that is another AIHub or another user: create a new profile for it; this Cell keeps serving ${cur} (nothing was applied)`,
    );
  }
  return user;
}

/** "" = none */
function meUser(raw: unknown): string {
  const text = raw instanceof Uint8Array ? Buffer.from(raw).toString('utf8') : typeof raw === 'string' ? raw : '';
  try {
    const doc = JSON.parse(text) as { id?: unknown };
    return typeof doc.id === 'string' ? doc.id : '';
  } catch {
    return '';
  }
}

/**
 * Verifies as a reload would, then registers the address so a start that finds the file on it resumes the change. Call
 * it before the Cell's file names the address. A refusal registers nothing.
 */
export async function prepareServerChange(core: HubCore, server: string): Promise<{ server: string; user: string }> {
  let next: string;
  try {
    next = normalizeServer(server);
  } catch (err) {
    throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'prepare-server: ' + errorText(err) + '; nothing was changed');
  }
  let cur: string;
  try {
    cur = normalizeServer(core.server);
  } catch (err) {
    throw conflict('prepare-server: this Cell has no AIHub server (' + errorText(err) + '); nothing was changed');
  }
  return core.applyLock.run(async () => {
    if (next === cur || next === core.pendingServer) return { server: next, user: (await readIdentity(core.dataDir))?.user ?? '' };
    if (core.serverSwitching) throw conflict(`prepare-server: this Cell is restarting on ${core.pendingServer}; change its address once it serves there (nothing was changed)`);
    const user = await verifyServerChange(core, next, 'prepare-server', cur);
    try {
      await persistConnection(core, core.effectiveKey, next);
    } catch (err) {
      throw internal('prepare-server: register the address change: ' + errorText(err));
    }
    return { server: next, user };
  });
}

/**
 * The Hub user a credential answers for (verr: it could not be verified) and the one the Cell belongs to ("" = not
 * known yet).
 */
async function keyUsers(core: HubCore, server: string, key: string): Promise<{ user: string; recorded: string; verr: unknown }> {
  const digest = createHash('sha256').update(server + '\n' + key).digest('hex');
  const memo = core.keyCheck;
  let user = '';
  let verr: unknown = null;
  if (memo !== null && memo.user !== '' && memo.digest === digest && Date.now() - memo.atMs < KeyCheckTTLMs) {
    user = memo.user;
  } else {
    try {
      user = await verifyKeyUser(core, server, key);
      if (user !== '') core.keyCheck = { digest, user, atMs: Date.now() };
    } catch (err) {
      verr = err;
    }
  }
  let recorded = core.hb.operator;
  const id = await readIdentity(core.dataDir);
  if (id !== null && id.user !== '') recorded = id.user;
  return { user, recorded, verr };
}

/** The refusal is the one a reload of this key would get; changes nothing. */
export async function verifyCandidateKey(core: HubCore, key: string): Promise<string> {
  if (!/\P{White_Space}/u.test(key)) {
    throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'verify-key: an api_key is required; nothing was changed');
  }
  try {
    normalizeServer(core.server);
  } catch (err) {
    throw conflict('verify-key: this Cell has no AIHub server to verify a credential against (' + errorText(err) + '); nothing was changed');
  }
  const { user, recorded, verr } = await keyUsers(core, core.server, key);
  if (verr !== null) {
    throw conflict('verify-key: the AIHub did not verify the new api_key (' + errorText(verr) + ') — an unverified key is never taken; nothing was changed');
  }
  if (recorded !== '' && user !== recorded) {
    throw conflict(
      `verify-key: the new api_key belongs to another Hub user (${user}, the Cell's is ${recorded}) — a Cell never changes its user in place; create a new profile for that user (nothing was changed)`,
    );
  }
  return user;
}

/** A key removed from the file is recorded: the persisted copy must not stand in for it. */
async function recordKeyRemoval(core: HubCore, effective: string): Promise<string> {
  try {
    await persistConnection(core, effective);
  } catch (err) {
    throw internal('config reload: persist the removal: ' + errorText(err));
  }
  core.connNotice =
    'the file has no api_key: the Cell runs on its effective credential until the Host restarts, then holds none and refuses AIHub business — set a key in Settings › AIHub';
  return KeyRemovedOutcome;
}

/** "" = it holds one */
export function missingCredential(core: HubCore): string {
  try {
    normalizeServer(core.server);
  } catch {
    return '';
  }
  if (core.effectiveKey !== '') return '';
  return `api_key is not set in ${core.configPath} [hub.${core.profile}] — this Cell holds no AIHub credential; set one in Settings › AIHub`;
}

export function setConnNotice(core: HubCore, why: string): void {
  core.connNotice = why;
}

export function connectionNotice(core: HubCore): string {
  return core.connNotice;
}

/** A file credential that differs at start goes through the identity check; the outcome is only logged. */
export async function adoptFileKey(core: HubCore): Promise<void> {
  const key = core.fileAPIKey;
  if (key === '') return;
  await core.applyLock.run(async () => {
    let outcome: string;
    try {
      outcome = await checkConnectionChange(core, core.server, key);
    } catch (err) {
      core.ports.log(`daemon: Cell ${core.profile} keeps its effective api_key: ${errorText(err)}`);
      return;
    }
    if (outcome !== '') core.ports.log(`daemon: Cell ${core.profile}: ${outcome}`);
  });
}

async function verifyKeyUser(core: HubCore, server: string, key: string): Promise<string> {
  const c = core.ports.newHub(server, key);
  if (core.machineKey !== null) c.setMachineIdentity(core.machineID, core.machineKey.key);
  const res = await c.heartbeat(heartbeatRequest(core, false));
  return res.operator_id;
}

async function persistConnection(core: HubCore, apiKey: string, pendingServer = core.pendingServer): Promise<void> {
  await writeEffective(core.dataDir, { apiKey, ...(pendingServer !== '' && { pendingServer }) });
}

function safeIdle(core: HubCore): boolean {
  return core.ports.jobs().length === 0 && core.ports.queue.idle() && core.ports.tasksHeld() === 0;
}

export async function maybeSwitchConnection(core: HubCore): Promise<void> {
  const release = core.applyLock.tryLock();
  if (release === null) return; // a reload is deciding the connection: the next tick retries
  try {
    if (core.pendingServer !== '' && !core.serverSwitching && safeIdle(core)) await switchServer(core);
  } finally {
    release();
  }
}

/**
 * The caller holds applyLock. The order matters: identity.json first, so a start from then on runs on the new address,
 * then the record without the change, then the restart.
 */
async function switchServer(core: HubCore): Promise<void> {
  const next = core.pendingServer;
  let fileServer = '';
  try {
    fileServer = normalizeServer(connection(core.ports.loadFile(), core.profile || DefaultProfile).server);
  } catch {
    fileServer = '';
  }
  if (fileServer !== next) {
    try {
      await persistConnection(core, core.effectiveKey, '');
    } catch (err) {
      core.ports.log(`daemon: persist the dropped address change (the next tick retries): ${errorText(err)}`);
      return;
    }
    core.pendingServer = '';
    core.ports.log(`daemon: Cell ${core.profile} drops its address change to ${next}: its file no longer names it`);
    return;
  }
  try {
    const id = await readIdentity(core.dataDir);
    await writeIdentity(core.dataDir, { server: next, user: id?.user ?? '' });
  } catch (err) {
    core.ports.log(`daemon: record the new AIHub address (the next tick retries): ${errorText(err)}`);
    return;
  }
  crashAt('cell.server-switch.identity-written');
  try {
    await persistConnection(core, core.effectiveKey, '');
  } catch (err) {
    // the identity names the new address already: the next start clears the record's leftover
    core.ports.log(`daemon: clear the switched address change from the record: ${errorText(err)}`);
  }
  core.serverSwitching = true;
  core.ports.log(`daemon: Cell ${core.profile} moves to ${next} (it was idle): the Host restarts it on the new address`);
  core.ports.reinstall(`its AIHub address changed to ${next}`);
}
