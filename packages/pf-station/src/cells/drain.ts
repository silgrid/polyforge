// drain.ts — a connection change drains the Cell before it switches (polyforge#286 dev.29 E5). Go:
// internal/polyforge/daemon/drain.go. The invariant kept (cut-list M5): a verified same-identity api_key rotation is
// pending — new submits, automatic claims and task spawns are refused DAEMON-409 — until the Cell is safe-idle; then
// the dispatch tick switches the hub client to it. Identity never changes in place: another server is refused with
// the new-profile route, another Hub user's key is refused, an unverifiable key is never taken.
//
// The effective and pending keys live in core (memory) and effective-connection.json (0600); no answer carries one.
//
// A forced rotation (dev.31 ROTDRAIN): the safe-idle wait protects nothing once the AIHub refuses the effective key —
// no job holds the key (the Cell's one hub client stamps it per request; git pushes use the session secret; step and
// task environments drop it), and every held job's AIHub call with it is refused, so the wait only deadlocks (the
// held jobs need the AIHub to finish). switchIfRejected: when GET /api/v1/me answers the effective key with the typed
// AUTH-401 and the pending key with 200, the Cell switches at once, whatever it holds, and marks the rotation
// (reverify_held, written with the switch) until the runtime checked every held record against the AIHub it now uses
// (reverifyHeld: a work item that AIHub does not have — an `aihub delete` left an empty store — is released). Any
// other answer leaves the drain as it was. The start probes before the runtime reconciles (startRotation), the
// dispatch tick while a rotation waits on held work (rotationTick); a kill -9 at any point resumes from the record.
// Reach: station code only — no route, no step agent; the probes go out to the Cell's AIHub with its own keys.
//
// An AIHub address change (a named Cell only) takes the same drain: the new address must answer GET /api/v1/me for
// the Cell's effective key with the Hub user identity.json records — the same AIHub reached another way; another
// AIHub or user, or no answer, is refused and nothing changes. Verified, it is registered (pending_server) before
// the Cell's file names it, so a kill -9 between the steps resumes the drain instead of refusing the file; once
// safe-idle the identity is rewritten and the Host restarts the Cell on its file. The drain is kept even though the
// AIHub is the same one: running capsules hold `<server>/git` remotes written at their claim.

import { createHash } from 'node:crypto';
import { DefaultProfile, normalizeServer } from '@polyforge/pf-core/config';
import { at as crashAt } from '@polyforge/pf-core/crashpoint';
import * as gostd from '@polyforge/pf-core/gostd';
import { ERROR_CODES } from '@polyforge/pf-core/contract';
import { PfError, asPfError, errorText } from '@polyforge/pf-core/errors';
import type { CellCore } from './core.ts';
import { readEffective, readIdentity, writeEffective, writeIdentity } from './files.ts';
import { heartbeatRequest } from './heartbeat.ts';

/** Go keyCheckTTL: how long a successful identity check of one credential stands. */
export const KeyCheckTTLMs = 60_000;

/** Go keyAppliedOutcome. */
export const KeyAppliedOutcome = 'applied: the Cell held no api_key; the verified key (same Hub user) is its credential now';

/** Go keyRemovedOutcome. */
export const KeyRemovedOutcome =
  'pending restart: the file has no api_key — the Cell keeps its effective credential until the Host restarts; from then on it holds none and refuses AIHub business naming the missing key (set a key of the same Hub user to keep it serving)';

const conflict = (detail: string) => new PfError(ERROR_CODES.ErrDaemonConflict, detail);
const internal = (detail: string) => new PfError(ERROR_CODES.ErrDaemonInternal, detail);

/** The reload outcome of a verified AIHub address change. */
export const ServerPendingOutcome =
  'pending: the AIHub address change (same AIHub, same Hub user) drains — new submits wait, the Host restarts the Cell on the new address by itself once idle';

/** Go pendingChange: the Cell's pending connection change ("" = none). */
export function pendingChange(core: CellCore): string {
  if (core.pendingServer !== '') return `AIHub address change to ${core.pendingServer} (same AIHub, same Hub user) waits for the Cell to go idle`;
  if (core.pendingKey === '') return '';
  return 'api_key rotation (same identity) waits for the Cell to go idle';
}

/** Go drainRefusal: the one refusal of new work while a change drains (PfError DAEMON-409), the upgrade drain's, or null. */
export function drainRefusal(core: CellCore): Error | null {
  const p = pendingChange(core);
  if (p !== '') {
    return conflict(
      'this Cell is draining for a pending connection rotation (' +
        p +
        '): new submits, automatic claims and task spawns are refused and nothing is queued — retry once the Cell switched; queries, answers, resume and cancel of existing work go on',
    );
  }
  return core.ports.upgradeDrainRefusal();
}

/**
 * Go drainGate + d.admitting.Add(1) (E2 JobsCell.beginAdmit): called synchronously right after a null drainRefusal;
 * the answer (Add(-1)) is called once the admission's enqueue settled.
 */
export function beginAdmit(core: CellCore): () => void {
  core.admitting++;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    core.admitting--;
  };
}

/** Go checkConnectionChange: a reload's identity rules — the outcome to report, or a PfError refusal. */
export async function checkConnectionChange(core: CellCore, newServer: string, newKey: string): Promise<string> {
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
  const pending = core.pendingKey;
  if (newKey === '' && effective !== '') {
    // decided before the equality checks: with no rotation pending the empty file key equals the empty pending one
    return recordKeyRemoval(core, effective);
  }
  if (newKey === effective && pending !== '') {
    // the file is back on the effective key: the rotation toward a key the file no longer names is dropped
    try {
      await persistConnection(core, effective, '');
    } catch (err) {
      throw internal('config reload: persist the dropped rotation: ' + errorText(err));
    }
    core.pendingKey = '';
    core.connNotice = '';
    return '';
  }
  if (newKey === effective || newKey === pending) {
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
  if (effective === '') {
    // a Cell holding no credential has nothing in flight on the Hub to drain: the verified key is taken at once
    try {
      await persistConnection(core, newKey, '');
    } catch (err) {
      throw internal('config reload: persist the connection: ' + errorText(err));
    }
    core.ports.hub.setAPIKey(newKey);
    core.effectiveKey = newKey;
    core.pendingKey = '';
    core.connNotice = '';
    return KeyAppliedOutcome;
  }
  core.pendingKey = newKey;
  core.connNotice = '';
  try {
    await persistConnection(core, core.effectiveKey, newKey);
  } catch (err) {
    throw internal('config reload: persist the pending change: ' + errorText(err));
  }
  return 'pending: same-identity api_key rotation drains — new submits wait, the Cell switches by itself once idle';
}

/**
 * A reload's AIHub address rules (run before checkConnectionChange): the outcome to report ("" = no change), or a
 * PfError refusal that changed nothing. A file back on the current address drops a pending change.
 */
export async function checkServerChange(core: CellCore, newServer: string, newKey: string): Promise<string> {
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
  const keyChanged = newKey !== '' && newKey !== core.effectiveKey && newKey !== core.pendingKey;
  if (next === cur) {
    if (core.pendingServer === '') return ''; // a registration the file never followed is the next start's to clear
    // the file is back on the current address: the change is dropped
    if (core.serverSwitching) throw conflict(`config reload: this Cell is restarting on ${core.pendingServer}; reload once it serves there (nothing was applied)`);
    try {
      await persistConnection(core, core.effectiveKey, core.pendingKey, core.reverifyHeld, '');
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
    await persistConnection(core, core.effectiveKey, core.pendingKey);
  } catch (err) {
    core.pendingServer = '';
    throw internal('config reload: persist the pending address change: ' + errorText(err));
  }
  return ServerPendingOutcome;
}

/**
 * The checks before a Cell moves to next (normalized, ≠ the current address): a named Cell, no key rotation
 * draining, no other Cell on next, and next answering the effective key for the recorded Hub user. Changes nothing.
 */
async function verifyServerChange(core: CellCore, next: string, what: string, cur: string): Promise<string> {
  if (core.profile === '' || core.profile === DefaultProfile) {
    throw conflict(
      `${what}: the server changed from ${cur} to ${next} — a Cell never changes its AIHub in place; create a new profile for the other AIHub (this Cell keeps serving ${cur}; nothing was applied)`,
    );
  }
  if (core.pendingKey !== '') {
    throw conflict(`${what}: an api_key rotation still drains — change the AIHub address once the Cell switched (nothing was applied)`);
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
    user = meUser(await core.ports.newHub(next, core.effectiveKey, core.rotationTiming.timeoutMs).me());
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

/** The user id of a GET /api/v1/me answer ("" = none). */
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
 * The check before the Cell's file names a new AIHub address (POST /profiles/{profile}/prepare-server): verified as a
 * reload would, then registered so a start finding the file on it resumes the change. The current address is no
 * change. Answers the normalized address and the Hub user; a refusal registers nothing.
 */
export async function prepareServerChange(core: CellCore, server: string): Promise<{ server: string; user: string }> {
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
      await persistConnection(core, core.effectiveKey, core.pendingKey, core.reverifyHeld, next);
    } catch (err) {
      throw internal('prepare-server: register the address change: ' + errorText(err));
    }
    return { server: next, user };
  });
}

/**
 * Go keyUsers: the Hub user a credential answers for (verr: it could not be verified) and the Hub user the Cell
 * belongs to ("" = not known yet): the recorded identity first, else the last heartbeat's.
 */
async function keyUsers(core: CellCore, server: string, key: string): Promise<{ user: string; recorded: string; verr: unknown }> {
  const digest = createHash('sha256').update(gostd.encodeGoString(server + '\n' + key)).digest('hex');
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

/** Go verifyCandidateKey: the Hub user a candidate key answers for, or the refusal a reload of it would get; changes nothing. */
export async function verifyCandidateKey(core: CellCore, key: string): Promise<string> {
  if (gostd.trimSpace(key) === '') {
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

/** Go recordKeyRemoval: an api_key removed from the file is decided, never shadowed by the persisted copy. */
async function recordKeyRemoval(core: CellCore, effective: string): Promise<string> {
  try {
    await persistConnection(core, effective, '');
  } catch (err) {
    throw internal('config reload: persist the dropped rotation: ' + errorText(err));
  }
  core.pendingKey = '';
  core.connNotice =
    'the file has no api_key: the Cell runs on its effective credential until the Host restarts, then holds none and refuses AIHub business — set a key with `pf config set api_key` (stdin)';
  return KeyRemovedOutcome;
}

/** Go missingCredential: why a Cell holding no api_key refuses AIHub business ("" = it holds one). */
export function missingCredential(core: CellCore): string {
  try {
    normalizeServer(core.server);
  } catch {
    return '';
  }
  if (core.effectiveKey !== '') return '';
  return `api_key is not set in ${core.configPath} — this Cell holds no AIHub credential; set one with \`pf config set api_key\` (stdin)`; // E5-2: `pf config set` applies at once (M5)
}

/** Go setConnNotice. */
export function setConnNotice(core: CellCore, why: string): void {
  core.connNotice = why;
}

/** Go connectionNotice ("" = none). */
export function connectionNotice(core: CellCore): string {
  return core.connNotice;
}

/** Go adoptFileKey: a differing file credential at start goes through the identity check (log-only). */
export async function adoptFileKey(core: CellCore): Promise<void> {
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

/** Go verifyKeyUser: one heartbeat of this Cell's machine identity with key. */
async function verifyKeyUser(core: CellCore, server: string, key: string): Promise<string> {
  const c = core.ports.newHub(server, key);
  if (core.machineKey !== null) c.setMachineIdentity(core.machineID, core.machineKey.key);
  const res = await c.heartbeat(heartbeatRequest(core, false));
  return res.operator_id;
}

/** The connection record as the Cell holds it: apiKey and pending, the forced rotation's mark and the address change kept. */
async function persistConnection(core: CellCore, apiKey: string, pending: string, reverifyHeld = core.reverifyHeld, pendingServer = core.pendingServer): Promise<void> {
  await writeEffective(core.dataDir, { apiKey, pendingAPIKey: pending, reverifyHeld, ...(pendingServer !== '' && { pendingServer }) });
}

/** Go safeIdle: no job record, no queued or in-flight submit, no admitting reservation, no admitted task. */
export function safeIdle(core: CellCore): boolean {
  return core.admitting === 0 && core.ports.jobs().length === 0 && core.ports.queue.idle() && core.ports.tasksHeld() === 0;
}

/** Go maybeSwitchConnection: the dispatch tick's switch of a pending rotation once the Cell is idle. */
export async function maybeSwitchConnection(core: CellCore): Promise<void> {
  const release = core.applyLock.tryLock();
  if (release === null) return; // a reload is deciding the connection: the next tick retries
  try {
    if (core.pendingServer !== '') {
      if (!core.serverSwitching && safeIdle(core)) await switchServer(core);
      return;
    }
    const pending = core.pendingKey;
    if (pending === '') return;
    // the idle decision and the admissions run on one event loop: no admission can land between it and the switch
    // below except across the record's write, and every admission after the decision still finds the rotation
    // pending (it is cleared only after the write)
    if (!safeIdle(core)) return;
    if (await applySwitch(core, pending, core.reverifyHeld)) core.ports.log(`daemon: Cell ${core.profile} switched to its rotated api_key (it was idle)`);
  } finally {
    release();
  }
}

/**
 * The address switch of an idle Cell (the caller holds applyLock): identity.json first — from then on a start runs on
 * the new address — then the record without the change, then the Host's restart of the Cell. Admissions stay refused
 * until the old runtime stopped. A file no longer naming the address drops the change.
 */
async function switchServer(core: CellCore): Promise<void> {
  const next = core.pendingServer;
  let fileServer = '';
  try {
    fileServer = normalizeServer(core.ports.loadFile().server);
  } catch {
    fileServer = '';
  }
  if (fileServer !== next) {
    try {
      await persistConnection(core, core.effectiveKey, core.pendingKey, core.reverifyHeld, '');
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
    await persistConnection(core, core.effectiveKey, core.pendingKey, core.reverifyHeld, '');
  } catch (err) {
    // the identity names the new address already: the next start clears the record's leftover
    core.ports.log(`daemon: clear the switched address change from the record: ${errorText(err)}`);
  }
  core.serverSwitching = true;
  core.ports.log(`daemon: Cell ${core.profile} moves to ${next} (it was idle): the Host restarts it on the new address`);
  core.ports.reinstall(`its AIHub address changed to ${next}`);
}

/** The switch itself (the caller holds applyLock): the record first (with mark), then the client and memory. */
async function applySwitch(core: CellCore, pending: string, mark: boolean): Promise<boolean> {
  try {
    await persistConnection(core, pending, '', mark);
  } catch (err) {
    core.ports.log(`daemon: persist the switched connection (the next tick retries): ${errorText(err)}`);
    return false;
  }
  core.ports.hub.setAPIKey(pending);
  core.effectiveKey = pending;
  core.pendingKey = '';
  core.reverifyHeld = mark;
  return true;
}

/** ROTDRAIN: what the Cell's AIHub answers GET /api/v1/me with key — ok, rejected (the typed AUTH-401 only), or unknown. */
async function keyAnswer(core: CellCore, key: string): Promise<'ok' | 'rejected' | 'unknown'> {
  try {
    await core.ports.newHub(core.server, key, core.rotationTiming.timeoutMs).me();
    return 'ok';
  } catch (err) {
    return asPfError(err)?.code === ERROR_CODES.ErrAuthUnauthorized ? 'rejected' : 'unknown';
  }
}

/**
 * ROTDRAIN: a pending rotation switches at once when the AIHub refuses the effective key (typed AUTH-401 on GET
 * /api/v1/me) and takes the pending one (200) — the safe-idle wait is skipped, and the switch's record carries the
 * mark that has the runtime check the held records (reverifyAfterRotation). Answers whether it switched. Runs as one
 * turn of applyLock (a reload waits at most two probe bounds); never rejects.
 */
export async function switchIfRejected(core: CellCore): Promise<boolean> {
  return core.applyLock.run(async () => {
    const pending = core.pendingKey;
    if (pending === '' || core.effectiveKey === '') return false;
    if ((await keyAnswer(core, core.effectiveKey)) !== 'rejected') return false;
    if ((await keyAnswer(core, pending)) !== 'ok') return false;
    const held = core.ports.jobs().length;
    if (!(await applySwitch(core, pending, true))) return false;
    core.ports.log(
      `daemon: Cell ${core.profile} switched to its rotated api_key at once: the AIHub refuses the old one (AUTH-401), so no work can drain on it; ${held} job record(s) go on with the new key once the runtime checked them`,
    );
    return true;
  });
}

/**
 * ROTDRAIN: the runtime's check of every held record after a forced switch (RuntimeFacade.reverifyHeld), then the
 * mark cleared. A failed check (the runtime stopped) or a failed write keeps the mark: the tick, or the next start,
 * checks again. Rejects as the check did.
 */
export async function reverifyAfterRotation(core: CellCore): Promise<void> {
  if (!core.reverifyHeld) return;
  const held = core.ports.jobs().length;
  const released = await core.ports.reverifyHeld();
  await core.applyLock.run(async () => {
    await persistConnection(core, core.effectiveKey, core.pendingKey, false);
    core.reverifyHeld = false;
  });
  core.ports.log(
    `daemon: Cell ${core.profile}: the held records were checked after the forced key rotation — ${released} of ${held} job records released (the AIHub has no such work item; capsules quarantined), the others go on`,
  );
}

/**
 * ROTDRAIN: the Cell start's half, before the runtime reconciles its records — the mark a kill -9 left is read back
 * (the reconciliation then releases a CORE-404 record, and the tick runs the check), and a pending rotation whose old
 * key the AIHub refuses switches now, so no record is reconciled with a refused key. Never rejects.
 */
export async function startRotation(core: CellCore): Promise<void> {
  try {
    core.reverifyHeld = (await readEffective(core.dataDir))?.reverifyHeld === true;
  } catch (err) {
    core.ports.log(`daemon: Cell ${core.profile}: read the connection record: ${errorText(err)}`);
  }
  if (core.pendingKey !== '') await switchIfRejected(core);
}

/**
 * ROTDRAIN: the dispatch tick's half — at most every rotationTiming.probeEveryMs, off the tick: while a rotation waits
 * on held work, the probe (switchIfRejected); while the mark stands, the check. The answer settles when that run
 * ended (the tick does not await it; tests do).
 */
export function rotationTick(core: CellCore): Promise<void> {
  if (core.rotationBusy || Date.now() < core.rotationNextAt) return Promise.resolve();
  const probe = core.pendingKey !== '' && !safeIdle(core);
  if (!probe && !core.reverifyHeld) return Promise.resolve();
  core.rotationBusy = true;
  core.rotationNextAt = Date.now() + core.rotationTiming.probeEveryMs;
  return (async () => {
    try {
      if (probe) await switchIfRejected(core);
      if (core.reverifyHeld) await reverifyAfterRotation(core);
    } catch (err) {
      core.ports.log(`daemon: Cell ${core.profile}: the forced key rotation's check (retried): ${errorText(err)}`);
    } finally {
      core.rotationBusy = false;
    }
  })();
}
