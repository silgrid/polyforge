// facade.ts — the station's face of one Runtime (polyforge#286 dev.29 D1d): K0's seams.RuntimeFacade (the 26
// exported `*Runtime` methods the station calls) bound to r. Not a Go file: Go's daemon calls the methods on
// *Runtime directly. The methods recover.go/restart.go own (restart, resumePaused, saveTaskWIP) go to r.lc; the
// read face and the overlay doors to D1a; stageAdopt to D1f.

import type { runtime as seams } from '../../seams/index.ts';
import { applyStepOverrideTurn, manualModels, overrideTarget, pendingStepOverrides, stepTiersCatalog } from '../../../../workspace/index.ts';
import { canonicalID, jobInfo, list, persist, resolve, taskModels } from '../state/index.ts';
import { busy, call, drain, idle } from './actor.ts';
import {
  checkBundle, close, coreSeams, driverAnswerHandle, loadWorkspace, noteAlias, refusedBundles, run, start, stop,
  type Runtime,
} from './runtime.ts';

/** The RuntimeFacade of r (E6 hands it to the routes). */
export function runtimeFacade(r: Runtime): seams.RuntimeFacade {
  return {
    info: (wi) => jobInfo(r, wi),
    list: () => list(r),
    persist: () => persist(r),
    taskModels: (project) => taskModels(r, project, (p) => loadWorkspace(r, p)),
    stageAdopt: (signal, item, bundle) => coreSeams.stageAdopt(r, r.scene, signal, item, bundle),
    drain: (signal) => drain(r, signal),
    idle: () => idle(r),
    busy: (wi) => busy(r, wi),
    run: (signal) => run(r, signal),
    close: () => close(r),
    noteAlias: (alias, canonical) => noteAlias(r, alias, canonical),
    resolve: (id) => resolve(r, id),
    canonicalID: (wi) => canonicalID(r, wi),
    start: (signal, wi, opts) => start(r, signal, wi, opts),
    settled: (signal, wi) => call(r, signal, canonicalID(r, wi), async () => {}),
    loadWorkspace: (project) => loadWorkspace(r, project),
    checkBundle: (wi, project, bundle, pin) => checkBundle(r, wi, project, bundle, pin ?? null),
    refusedBundles: (pairs) => refusedBundles(r, pairs),
    stop: (signal, wi, reason) => stop(r, signal, wi, reason),
    driverAnswerHandle: (wi) => driverAnswerHandle(r, wi),
    saveTaskWIP: (signal, wi) => r.lc.saveTaskWIPOf(signal, wi),
    restart: (signal, resumeRecovery) => r.lc.restart(signal, resumeRecovery),
    resumePaused: (signal, wi) => r.lc.resumePaused(signal, wi),
    reverifyHeld: (signal) => r.lc.reverifyHeld(signal),
    // Runtime.ApplyStepOverride (stepoverrides.go:212): one turn of the canonical id's actor
    applyStepOverride: (signal, wi, ch) => {
      const id = overrideTarget(r, wi);
      return call(r, signal, id, () => applyStepOverrideTurn(r, id, ch, signal, coreSeams.commitPush));
    },
    pendingStepOverrides: (wi) => pendingStepOverrides(r, wi),
    manualModels: (wi) => manualModels(r, wi),
    stepTiersCatalog: () => stepTiersCatalog(r),
  };
}
