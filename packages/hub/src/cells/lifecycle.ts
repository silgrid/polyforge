// lifecycle.ts — Cells added, repaired and reloaded at runtime (polyforge#286 dev.29 E5). Go:
// internal/polyforge/daemon/lifecycle.go (applyProfile, removeLocked, verifyKeyRoute's half) and cells.go
// machineIDConflict. The config files are the truth: the writer (C4's cell ops, the workstation service) writes the
// Cell file under the cross-process write lock (pf-core config F16), then asks the Host to apply it. Not ported:
// PATCH/DELETE /profiles (TS-SPLIT §9.1 R-1/R-3) and cleanup (Y4); a removal stays reachable as a reload of a profile
// whose file is gone.

import { DefaultProfile, normalizeServer, validName } from '../config/cellcfg.ts';
import { HostSet } from '@polyforge/pf-core/config';
import * as gostd from '@polyforge/pf-core/gostd';
import { ERROR_CODES, type cli } from '../../../contract/index.ts';
import { PfError, errorText } from '@polyforge/kernel';
import type { Hub } from '../../../pf-station/src/routes/index.ts';
import { prepareServerChange, setConnNotice, verifyCandidateKey } from './drain.ts';
import { identityMismatch, readEffective } from './files.ts';
import { hubStarted } from './identity.ts';
import type { HubEntry, HubRegistry } from './registry.ts';
import { hubPlan, heldWork, reloadConfig } from './reload.ts';

/** Go machineIDConflict: why a Cell sharing its machine id is invalid. */
export function machineIDConflict(profile: string, id: string, holders: readonly string[]): string {
  return `machine id ${gostd.goQuote(id)} is shared by the Cells ${holders.join(', ')} — every Cell needs its own (its step and task processes are told apart by it): set a distinct [daemon] machine_id in Cell ${gostd.goQuote(profile)}'s file and delete that Cell's daemon-id file (${['cells', profile, 'daemon-id'].join('/')}; it already holds the shared id), then repair the Cell`;
}

const conflict = (detail: string) => new PfError(ERROR_CODES.ErrDaemonConflict, detail);

/**
 * Go applyProfile: re-reads one profile's file and makes the registry match it — an absent Cell is added, an invalid
 * or removed one repaired, a serving one reloaded in place (same identity only), a gone file removes. PfError on
 * refusal; the registry keeps what it served.
 */
export async function applyProfile(reg: HubRegistry, profile: string): Promise<cli.ConfigReloadResponse> {
  const bad = validName(profile);
  if (bad !== '') throw new PfError(ERROR_CODES.ErrDaemonBadInput, bad);
  return reg.lifeLock.run(() => applyLocked(reg, profile));
}

async function applyLocked(reg: HubRegistry, profile: string): Promise<cli.ConfigReloadResponse> {
  const q = gostd.goQuote(profile);
  if (profile === DefaultProfile) return reloadConfig(reg.coreOf(reg.resolve(DefaultProfile)));
  let set: HostSet;
  try {
    set = HostSet.load(reg.hostPath);
  } catch (err) {
    throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'the Host file is invalid; nothing was applied: ' + errorText(err));
  }
  const c = set.hubs.findLast((x) => x.profile === profile);
  const e = reg.entry(profile);
  if (c === undefined) {
    if (e !== undefined) {
      // the file is gone: a hand removal
      await removeLocked(reg, profile);
      return { outcomes: [{ key: 'cell ' + profile, status: 'removed', detail: 'its file is gone; the state dir is kept' }] };
    }
    throw new PfError(
      ERROR_CODES.ErrDaemonNotFound,
      `unknown profile ${q}: no Cell file ${reg.hubPath(profile)} exists — write it (or add the Cell in the host page's 设置 › AIHub) first`, // E5-1
    );
  }
  // a serving Cell's reload judges a changed server itself (drain.ts checkServerChange)
  if (e === undefined || e.hub === null) {
    const why = await identityMismatch(profile, reg.hubDataDir(profile), c.cfg?.server ?? '');
    if (why !== '' && !(await registeredServer(reg.hubDataDir(profile), c.cfg?.server ?? ''))) throw conflict(why);
  }
  if (c.invalid !== '') {
    // a serving Cell keeps serving its last valid runtime; an absent or broken one stays (or becomes) visibly invalid
    let serving: Hub | null = null;
    if (e !== undefined && e.hub === null) e.invalid = c.invalid;
    else if (e === undefined) reg.install({ profile, file: c.path, hub: null, invalid: c.invalid, removed: false });
    else serving = e.hub;
    if (serving !== null) {
      setConnNotice(
        reg.coreOf(serving),
        'its file is not applied (' +
          c.invalid +
          '): the Cell serves its last valid runtime until the file is fixed; at the next Host start an invalid file leaves the Cell invalid',
      );
    }
    throw conflict(`Cell ${q} was not changed: ${c.invalid}`);
  }
  if (e !== undefined && e.hub !== null) return reloadConfig(reg.coreOf(e.hub));
  // add, repair or restore: assemble and start a fresh runtime
  const ne: HubEntry = { profile, file: c.path, hub: null, invalid: '', removed: false };
  try {
    ne.hub = await reg.lifecycle.assemble(c);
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
    // the files were judged by HostSet.load; the Cells serve their live mappings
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
  if (e === undefined) throw new PfError(ERROR_CODES.ErrDaemonNotFound, `unknown profile ${gostd.goQuote(profile)}: no such Cell`);
  if (e.hub !== null) {
    const held = heldWork(reg.coreOf(e.hub));
    if (held.length > 0) {
      throw conflict(`Cell ${gostd.goQuote(profile)} still holds work (${held.join(', ')}) — finish, wrap or cancel it first; nothing was removed`);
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
