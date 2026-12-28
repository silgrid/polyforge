import { candidatePicks, modelRef, type LaneHeader } from '@polyforge/contract';
import type { protocol } from '@polyforge/contract/host';
import { topics } from '@polyforge/events';
import type { HubEngine } from '@polyforge/hub/host';
import { PfError } from '@polyforge/kernel';
import { agyStepRefusal } from '@polyforge/session/service';
import { readPiModels } from '@polyforge/settings';
import { override, overrideView } from '@polyforge/workspace';
import type { EngineCall } from './routes.ts';

const bad = (message: string) => new PfError('DAEMON-400', message);

export async function changeSettings({ c, req, services, body }: EngineCall, wi: string) {
  const request = body as unknown as protocol.OverrideWriteRequest;
  const { cfg } = req.hub as HubEngine;
  const available = request.models && await readPiModels(cfg.harnessRoot || cfg.dataDir);
  // Only the capsule push for this ledger entry counts, not a periodic retry of a previous revision.
  let seq = 0, published = false;
  const stop = services.bus.subscribe([topics.run(c.hub, wi)], null, event => {
    if ('kind' in event && event.kind === 'published' && (event.data as { seq?: number } | undefined)?.seq === seq) published = true;
  });
  try {
    const result = await c.guard.settings(wi, run => {
      const change = override(run, request);
      if (request.skip != null && c.guard.ledger(wi).some(({ change }) => change.kind === 'step.started' && change.step === request.step)) {
        throw new PfError('DAEMON-409', `Step ${request.step} has already started.`);
      }
      if (request.models) for (const candidate of change.result.step.models!) {
        const pick = candidatePicks(candidate);
        if (!pick || !modelRef(pick.requested.model)) throw bad(`Invalid model candidate: ${candidate}`);
        if (pick.harness === 'pi' && !available?.has(pick.model)) throw bad(`Pi model ${pick.model} is not in step-agent/models.json.`);
        const spec = (run.lane.header as LaneHeader | undefined)?.steps?.find(step => step.id === request.step);
        const refusal = pick.harness === 'antigravity' ? agyStepRefusal(spec?.access as Parameters<typeof agyStepRefusal>[0]) : undefined;
        if (refusal) throw bad(refusal);
      }
      if (run.awaiting === 'owner' && !c.claims.sessionID(wi)) {
        change.result.step.pending = true;
        change.result.note = 'recorded locally for the next claim';
        return { ...change, defer: request.step };
      }
      seq = run.seq + 1;
      return change;
    });
    return { ...result, published };
  } finally { stop(); }
}

export function settingsView({ c }: EngineCall, wi: string) {
  const run = c.guard.get(wi);
  const pending = c.guard.pendingSettings(run);
  if (!pending) return overrideView(run);
  const view = overrideView({ ...run, settings: pending.settings });
  for (const step of view.steps ?? []) if (pending.steps.includes(step.id)) step.pending = true;
  return view;
}
