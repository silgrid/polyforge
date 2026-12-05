// drain.ts — a connection change drains the Cell before it switches (polyforge#286 dev.29 E5). Go:
// internal/polyforge/daemon/drain.go. The invariant kept (cut-list M5): a verified same-identity api_key rotation is
// pending — new submits, automatic claims and task spawns are refused DAEMON-409 — until the Cell is safe-idle; then
// the dispatch tick switches the hub client to it. Identity never changes in place: another server is refused with
// the new-profile route, another Hub user's key is refused, an unverifiable key is never taken.
//
// The effective and pending keys live in core (memory) and effective-connection.json (0600); no answer carries one.

import { createHash } from 'node:crypto';
import { normalizeServer } from '@polyforge/pf-core/config';
import * as gostd from '@polyforge/pf-core/gostd';
import { ERROR_CODES } from '@polyforge/pf-core/contract';
import { PfError } from '@polyforge/pf-core/errors';
import type { CellCore } from './core.ts';
import { readIdentity, writeEffective } from './files.ts';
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

/** Go err.Error(). */
function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Go pendingChange: the Cell's pending connection change ("" = none). */
export function pendingChange(core: CellCore): string {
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
    throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'config reload: ' + errText(err));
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
      await writeEffective(core.dataDir, { apiKey: effective, pendingAPIKey: '' });
    } catch (err) {
      throw internal('config reload: persist the dropped rotation: ' + errText(err));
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
    setConnNotice(core, "the file's api_key is not adopted: its identity could not be verified (" + errText(verr) + ')');
    throw conflict(
      "config reload: the new api_key's identity could not be verified (" +
        errText(verr) +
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
      await writeEffective(core.dataDir, { apiKey: newKey, pendingAPIKey: '' });
    } catch (err) {
      throw internal('config reload: persist the connection: ' + errText(err));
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
    await writeEffective(core.dataDir, { apiKey: core.effectiveKey, pendingAPIKey: newKey });
  } catch (err) {
    throw internal('config reload: persist the pending change: ' + errText(err));
  }
  return 'pending: same-identity api_key rotation drains — new submits wait, the Cell switches by itself once idle';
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
    throw conflict('verify-key: this Cell has no AIHub server to verify a credential against (' + errText(err) + '); nothing was changed');
  }
  const { user, recorded, verr } = await keyUsers(core, core.server, key);
  if (verr !== null) {
    throw conflict('verify-key: the AIHub did not verify the new api_key (' + errText(verr) + ') — an unverified key is never taken; nothing was changed');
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
    await writeEffective(core.dataDir, { apiKey: effective, pendingAPIKey: '' });
  } catch (err) {
    throw internal('config reload: persist the dropped rotation: ' + errText(err));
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
      core.ports.log(`daemon: Cell ${core.profile} keeps its effective api_key: ${errText(err)}`);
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

/** Go safeIdle: no job record, no queued or in-flight submit, no admitting reservation, no admitted task. */
export function safeIdle(core: CellCore): boolean {
  return core.admitting === 0 && core.ports.jobs().length === 0 && core.ports.queue.idle() && core.ports.tasksHeld() === 0;
}

/** Go maybeSwitchConnection: the dispatch tick's switch of a pending rotation once the Cell is idle. */
export async function maybeSwitchConnection(core: CellCore): Promise<void> {
  const release = core.applyLock.tryLock();
  if (release === null) return; // a reload is deciding the connection: the next tick retries
  try {
    const pending = core.pendingKey;
    if (pending === '') return;
    // the idle decision and the admissions run on one event loop: no admission can land between it and the switch
    // below except across the record's write, and every admission after the decision still finds the rotation
    // pending (it is cleared only after the write)
    if (!safeIdle(core)) return;
    try {
      await writeEffective(core.dataDir, { apiKey: pending, pendingAPIKey: '' });
    } catch (err) {
      core.ports.log(`daemon: persist the switched connection (the next tick retries): ${errText(err)}`);
      return;
    }
    core.ports.hub.setAPIKey(pending);
    core.effectiveKey = pending;
    core.pendingKey = '';
    core.ports.log(`daemon: Cell ${core.profile} switched to its rotated api_key (it was idle)`);
  } finally {
    release();
  }
}
