// claimedparams.ts — the claim's consumption of a QUEUED work item's
// step_params attrs (polyforge#286 dev.29 D1a; Go:
// internal/polyforge/runtime/claimedparams.go).
//
// The values any machine's daemon wrote on the machine-signed attrs face
// while the work item was held by no one. The claim-time lane snapshot
// judges them: an entry whose step and param it declares with a legal
// value merges into the overlay record (keeping the entry's OWN write
// time, merged by mergePendingAspects' time rule), anything else is
// dropped with one stderr line — never a refused claim. The merged record
// is published at once and only that publish's success clears the aihub
// key; a failed publish keeps the key for the next claim.

import { join } from 'node:path';
import { DirWorkflows, readStepOverrides, writeStepOverrides, type StepOverride } from '@polyforge/pf-core/capsule';
import { load as loadLane, paramValueProblem, type Step } from '@polyforge/pf-core/workflow';
import { GoRawJSON } from '@polyforge/pf-core/contract';
import { WrappedError } from '@polyforge/pf-core/errors';
import type { JobCore, RuntimeCore } from './core.ts';
import {
  StepParamsKey, mergePendingAspects, publish, sprintContractErrors, stepParamsOfAttrs, type CommitPushFn, type StepParamAttr,
} from './stepoverrides.ts';

/** The overlay record's By label of a merged queued param (the attrs key the claim consumed). */
export const StepParamsClaimedBy = 'step_params';

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** sortedKeys: the map's keys in Go's string order (the stderr lines stay deterministic). */
export function sortedKeys<V>(m: ReadonlyMap<string, V>): string[] {
  return [...m.keys()].sort((a, b) => (Buffer.compare(Buffer.from(a), Buffer.from(b))));
}

/** declaresParam: the step's declared params carry name (an empty default is still a declaration). */
export function declaresParam(declared: ReadonlyMap<string, string> | null, name: string): boolean {
  return declared?.has(name) ?? false;
}

/**
 * claimedStepParams: the attrs' entries judged against the fresh capsule's
 * lane snapshot — the pending-shaped entries to merge (By=step_params, the
 * entry's own time). An entry the snapshot does not declare, or whose
 * value breaks the bound, is dropped with one stderr line.
 */
export function claimedStepParams(params: Map<string, Map<string, StepParamAttr>>, j: JobCore): Record<string, StepOverride> | null {
  const { lane, errors } = loadLane(join(j.capsuleDir, DirWorkflows, j.bundleName));
  if (!lane) {
    process.stderr.write(`runtime: ${j.wi}: the queued step params cannot be judged (the claim-time lane snapshot does not read): ${sprintContractErrors(errors)}; nothing merged\n`);
    return null;
  }
  const byID = new Map<string, Step>();
  for (const s of lane.steps) byID.set(s.id, s);
  const entries: Record<string, StepOverride> = {};
  for (const step of sortedKeys(params)) {
    const spec = byID.get(step) ?? null;
    const ps = params.get(step)!;
    for (const name of sortedKeys(ps)) {
      const entry = ps.get(name)!;
      let reason = '';
      if (!spec) reason = 'the lane declares no such step';
      else if (!declaresParam(spec.params, name)) reason = 'the lane declares no such param on the step';
      else if (paramValueProblem(entry.value) !== '') reason = paramValueProblem(entry.value);
      if (reason !== '') {
        process.stderr.write(`runtime: ${j.wi}: the queued step param ${step}.${name} is dropped at the claim (${reason})\n`);
        continue;
      }
      const e = (entries[step] ??= {});
      (e.params ??= {})[name] = { value: entry.value, by: StepParamsClaimedBy, at: entry.at };
    }
  }
  return entries;
}

/**
 * writeClaimedStepParams: the claim answer's step_params merged into the
 * fresh capsule's overlay record, the key cleared at aihub once the
 * merge's publish succeeded (or nothing was kept to publish).
 */
export async function writeClaimedStepParams(r: RuntimeCore, j: JobCore, signal: AbortSignal | null, commitPush: CommitPushFn): Promise<void> {
  const params = stepParamsOfAttrs(j.item?.attrs ?? null);
  if (!params || params.size === 0) return;
  const kept = claimedStepParams(params, j);
  if (kept && Object.keys(kept).length > 0) {
    let ov;
    try {
      ov = await readStepOverrides(j.capsuleDir);
    } catch (err) {
      throw new WrappedError(`merging the queued step params of ${j.wi}: `, err);
    }
    try {
      await writeStepOverrides(j.capsuleDir, mergePendingAspects(ov, kept));
    } catch (err) {
      throw new WrappedError("writing the fresh capsule's step params: ", err);
    }
    const pushed = await publish(signal, j, commitPush, "step params: the queued ticket's params merged at claim", (perr) =>
      `runtime: ${j.wi}: the claim's publish of the queued step params failed (the attrs key stays for the next claim; the job's own publishes carry the merge): ${perr}\n`);
    if (!pushed) return;
  }
  try {
    await r.hub.writeAttrs(j.wi, { key: StepParamsKey, value: new GoRawJSON('null') });
  } catch (err) {
    process.stderr.write(`runtime: ${j.wi}: clearing the consumed step_params attrs key failed (it merges again at the next claim): ${msg(err)}\n`);
  }
}
