// view.ts — Go: internal/polyforge/observe/view.go (polyforge#286 dev.29 D3d): the monitor's owner-facing
// projections for the status and watch faces (activity, live progress). Observe.activities / Observe.progress
// (observe.ts) answer them.

import type { protocol } from '@polyforge/pf-core/contract';

/**
 * Go: Activity — one work item's owner-facing liveness reading (the ops status face): when its current dispatch
 * began and when its harness last did REAL work (UI chatter never counts). The zero value (inDispatch false, the
 * dates absent) = no dispatch in flight (between steps, waiting on a human, or not yet started).
 */
export interface Activity {
  step: string;
  spawnN: number;
  /** absent = Go's zero time */
  stepStartedAt?: Date;
  /** absent = no work-class signal yet this dispatch */
  lastWorkAt?: Date;
  inDispatch: boolean;
  /** the in-flight dispatch's `<harness>:<model>[:<effort>]` (polyforge#176); "" = the harness default model */
  candidate: string;
  /** the in-flight dispatch's harness (pi | claude), named even when candidate is "" (the heartbeat's live summary) */
  harness: string;
  /** the current step's wait calls and their summed seconds over every dispatch this station watched (never judged) */
  waitCalls: number;
  waitSeconds: number;
  /** the dispatch's step-session context usage; null when unknown (contextusage.ts) */
  context: protocol.ContextUsage | null;
}

/**
 * Go: LiveProgress — one work item's live progress inside its current dispatch (the watch face): the command the
 * harness is running right now and how long it has run, the files it changed lately, and how many tools the
 * dispatch has used. The zero value (inDispatch false) = no dispatch in flight.
 */
export interface LiveProgress {
  inDispatch: boolean;
  step: string;
  /** the newest running tool's command line (the bash command, or the tool name plus its key argument); "" = none */
  command: string;
  commandAgeSec: number;
  /** the last few paths edit/write tools touched, oldest first (at most five); [] = Go's nil */
  recentFiles: string[];
  toolCalls: number;
  waitCalls: number;
  waitSeconds: number;
  /** null when unknown (contextusage.ts) */
  context: protocol.ContextUsage | null;
}

/** Go: Activity{} — the zero value. */
export function zeroActivity(): Activity {
  return { step: '', spawnN: 0, inDispatch: false, candidate: '', harness: '', waitCalls: 0, waitSeconds: 0, context: null };
}

/** Go: LiveProgress{} — the zero value. */
export function zeroLiveProgress(): LiveProgress {
  return { inDispatch: false, step: '', command: '', commandAgeSec: 0, recentFiles: [], toolCalls: 0, waitCalls: 0, waitSeconds: 0, context: null };
}
