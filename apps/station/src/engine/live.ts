// live.ts — the heartbeat's live summary of one Cell's jobs (polyforge#286 dev.31 FLEET; ARCH-TELEMETRY §2.2): the
// rows GET /status reads (statusJobs: the runtime's job, its execution.json reading, its in-flight dispatch) projected
// onto api.MachineLiveJob. No state of its own: the summary is what /status shows, read at the beat (cells/heartbeat.ts
// sends it once the AIHub's receipt carried telemetry_version ≥ 1).

import type { api, cli } from '../../../../packages/contract/index.ts';
import * as harness from '../../../../packages/session/src/harness/index.ts';
import type { Activity } from '../../../../packages/session/src/observe/index.ts';
import { CauseRateLimited } from '../../../../packages/session/src/supervise/index.ts';
import type { ExecFace } from '../../../../packages/pf-station/src/watch/index.ts';

/** One job as GET /status reads it: its /status row and the two readings the row came from. */
export interface LiveRow {
  /** the job's GET /status row */
  status: cli.StatusJob;
  /** its execution.json reading (execFaces); null = not read (not running, no live driver, no capsule) */
  face: ExecFace | null;
  /** its in-flight dispatch (observe); null or inDispatch false = none */
  act: Activity | null;
}

/** A candidate's harness, model and effort; an unparsable candidate gives none. */
function candidateParts(candidate: string): harness.Candidate | null {
  if (candidate === '') return null;
  try {
    return harness.parseCandidate(candidate);
  } catch {
    return null;
  }
}

/** One /status row projected onto the live summary's job (ARCH §2.2; omitempty fields left out when unknown). */
export function liveJob(r: LiveRow): api.MachineLiveJob {
  const s = r.status;
  const act = r.act !== null && r.act.inDispatch ? r.act : null;
  const j: api.MachineLiveJob = { wi: s.work_item_id, state: s.status, throttled: (s.retry_cause ?? '') === CauseRateLimited };
  const step = r.face?.step || act?.step || '';
  if (step !== '') j.step = step;
  if ((r.face?.round ?? 0) > 0) j.round = r.face!.round;
  if ((s.spawn_n ?? 0) > 0) j.spawn_n = s.spawn_n;
  // In a backoff no dispatch is in flight: the step's candidate is what the next one runs ("" = pi's default model, as
  // the driver dispatches it), so a throttled job still names the model a rate-limit alert is about.
  const backoff = act === null && r.face !== null && r.face.retryInMs > 0;
  const c = candidateParts(act !== null ? act.candidate : backoff ? r.face!.candidate ?? '' : '');
  const h = c?.harness || act?.harness || (backoff ? harness.Pi : '');
  if (h !== '') j.harness = h;
  if (c !== null) {
    j.model = c.model;
    if (c.effort !== '') j.effort = c.effort;
  }
  const started = act?.stepStartedAt?.toISOString() ?? r.face?.stepStartedAt ?? '';
  if (started !== '') j.step_started_at = started;
  const pct = s.context?.percent;
  if (pct !== undefined && pct !== null) j.context_pct = pct;
  return j;
}
