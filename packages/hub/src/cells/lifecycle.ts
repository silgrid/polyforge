import { configFile, DefaultProfile, normalizeServer, validName, type RuntimeConfig } from '@polyforge/settings';
import { validateHub } from '../config/connection.ts';
import { diagnosticString } from '@polyforge/kernel';
import { ERROR_CODES, type cli } from '../../../contract/index.ts';
import { PfError, errorText } from '@polyforge/kernel';
import type { Hub } from '@polyforge/contract/host';
import { prepareServerChange, setConnNotice, verifyCandidateKey } from './drain.ts';
import { identityMismatch, readEffective } from './files.ts';
import { hubStarted } from './identity.ts';
import type { HubEntry, HubRegistry } from './registry.ts';
import { hubPlan, heldWork, reloadConfig } from './reload.ts';

/** Go machineIDConflict: why a Cell sharing its machine id is invalid. */
export function machineIDConflict(profile: string, id: string, holders: readonly string[]): string {
  return `machine id ${diagnosticString(id)} is shared by the Cells ${holders.join(', ')} — every Cell needs its own (its step and task processes are told apart by it): set a distinct machine_id in [hub.${profile}] and delete that Cell's daemon-id file (${['cells', profile, 'daemon-id'].join('/')}; it already holds the shared id), then repair the Cell`;
}

const conflict = (detail: string) => new PfError(ERROR_CODES.ErrDaemonConflict, detail);

/** A refusal must leave the serving runtime intact. */
export async function applyProfile(reg: HubRegistry, profile: string): Promise<cli.ConfigReloadResponse> {
  const bad = validName(profile);
  if (bad !== '') throw new PfError(ERROR_CODES.ErrDaemonBadInput, bad);
  return reg.lifeLock.run(() => applyLocked(reg, profile));
}

async function applyLocked(reg: HubRegistry, profile: string): Promise<cli.ConfigReloadResponse> {
  const q = diagnosticString(profile);
  if (profile === DefaultProfile) return reloadConfig(reg.coreOf(reg.resolve(DefaultProfile)));
  let file: RuntimeConfig;
  try {
    file = configFile(reg.hostPath).runtime();
  } catch (err) {
    throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'the Host file is invalid; nothing was applied: ' + errorText(err));
  }
  const c = file.hub[profile];
  const e = reg.entry(profile);
  if (c === undefined) {
    if (e !== undefined) {
      await removeLocked(reg, profile);
      return { outcomes: [{ key: 'cell ' + profile, status: 'removed', detail: 'its section is gone; the state dir is kept' }] };
    }
    throw new PfError(
      ERROR_CODES.ErrDaemonNotFound,
      `unknown profile ${q}: no [hub.${profile}] in ${reg.hostPath} — add the Cell in the host page's 设置 › AIHub first`,
    );
  }
  // a serving Cell's reload judges a changed server itself (drain.ts checkServerChange)
  if (e === undefined || e.hub === null) {
    const why = await identityMismatch(profile, reg.hubDataDir(profile), c.server);
    if (why !== '' && !(await registeredServer(reg.hubDataDir(profile), c.server))) throw conflict(why);
  }
  const ne: HubEntry = { profile, file: reg.hostPath, hub: null, invalid: '', removed: false };
  try {
    validateHub(file, profile);
  } catch (error) {
    const invalid = errorText(error);
    if (e?.hub) setConnNotice(reg.coreOf(e.hub), `its file is not applied (${invalid}): the Cell serves its last valid runtime`);
    else reg.install({ ...ne, invalid });
    throw conflict(`Cell ${q} was not changed: ${invalid}`);
  }
  if (e?.hub) return reloadConfig(reg.coreOf(e.hub), file);
  try {
    ne.hub = await reg.lifecycle.assemble({ profile, file });
  } catch (err) {
    ne.invalid = 'load failure: ' + errorText(err);
  }
  if (ne.hub !== null) {
    const id = reg.coreOf(ne.hub).machineID;
    for (const other of reg.sorted()) {
      if (other.profile !== profile && other.hub !== null && reg.coreOf(other.hub).machineID === id) {
        ne.hub = null;
        ne.invalid = machineIDConflict(profile, id, [other.profile, profile]);
        break;
      }
    }
  }
  if (ne.hub !== null) {
    // Another hub may still serve a mapping that has changed on disk.
    const clash = reg.mappingConflict(profile, hubPlan(reg.coreOf(ne.hub)));
    if (clash !== '') {
      ne.hub = null;
      ne.invalid = 'its [workspace] mapping conflicts with a serving Cell — ' + clash;
    }
  }
  if (ne.hub !== null) {
    try {
      await reg.lifecycle.start(ne.hub);
    } catch (err) {
      ne.hub = null;
      ne.invalid = 'load failure: ' + errorText(err);
    }
  }
  reg.install(ne);
  if (ne.hub === null) throw conflict(`Cell ${q} could not be started: ${ne.invalid}`);
  await hubStarted(reg.coreOf(ne.hub));
  return { outcomes: [{ key: 'cell ' + profile, status: 'applied', detail: 'the Cell serves (no Host restart)' }] };
}

/** server (normalized) is the address change registered in dir: the assembly resumes it (identity.ts). */
async function registeredServer(dir: string, server: string): Promise<boolean> {
  let norm: string;
  try {
    norm = normalizeServer(server);
  } catch {
    return false;
  }
  return ((await readEffective(dir))?.pendingServer ?? '') === norm;
}

/** Go removeLocked: stops a Cell that holds no work and keeps its state dir (the caller holds reg.lifeLock). */
export async function removeLocked(reg: HubRegistry, profile: string): Promise<void> {
  if (profile === DefaultProfile) {
    throw new PfError(ERROR_CODES.ErrDaemonBadInput, "the default Cell cannot be removed (it is the Host file's own Cell)");
  }
  const e = reg.entry(profile);
  if (e === undefined) throw new PfError(ERROR_CODES.ErrDaemonNotFound, `unknown profile ${diagnosticString(profile)}: no such Cell`);
  if (e.hub !== null) {
    const held = heldWork(reg.coreOf(e.hub));
    if (held.length > 0) {
      throw conflict(`Cell ${diagnosticString(profile)} still holds work (${held.join(', ')}) — finish, wrap or cancel it first; nothing was removed`);
    }
    await reg.lifecycle.stop(e.hub, 'Cell removed');
  }
  e.hub = null;
  e.invalid = 'removed (its state dir ' + reg.hubDataDir(profile) + ' is kept)';
  e.removed = true;
}

/** Go verifyKeyRoute's half: the identity check of a candidate api_key against one serving Cell; nothing changes. */
export async function verifyHubKey(reg: HubRegistry, profile: string, apiKey: string): Promise<cli.KeyVerifyResponse> {
  const hub = reg.resolve(profile);
  const user = await verifyCandidateKey(reg.coreOf(hub), apiKey);
  return { profile, user };
}

/** POST /profiles/{profile}/prepare-server's half: the address check and registration on one serving Cell. */
export async function prepareHubServer(reg: HubRegistry, profile: string, server: string): Promise<{ profile: string; server: string; user: string }> {
  const hub = reg.resolve(profile);
  return { profile, ...(await prepareServerChange(reg.coreOf(hub), server)) };
}

/**
 * Stops a serving named Cell and starts it again from its file (its AIHub address changed once it was idle). A start
 * that fails leaves the Cell invalid with the reason, as a repair would; the caller logs a rejection.
 */
export async function reinstallHub(reg: HubRegistry, profile: string, cause: string): Promise<void> {
  if (profile === DefaultProfile) throw new Error('the default Cell is not restarted in place');
  await reg.lifeLock.run(async () => {
    const e = reg.entry(profile);
    if (e === undefined || e.hub === null) return;
    await reg.lifecycle.stop(e.hub, cause);
    e.hub = null;
    e.invalid = 'restarting: ' + cause;
    await applyLocked(reg, profile);
  });
}
