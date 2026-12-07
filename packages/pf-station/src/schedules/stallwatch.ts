// stallwatch.ts — the built-in handler stall-watch: one project's running and wrapping work items whose holding
// machine has been silent for offline_after go back to ready (force-end), so any host claims them and continues from
// the capsule chain. The holder and its session ride the request as evidence: AIHub checks them, and the heartbeat's
// age against its own floor, in the force-end's transaction, so a holder that came back or a session that changed is
// refused there and never here.
//
// Silence is read from the AIHub's live view (GET /fleet/live, any project member; the machines list is an admin's):
// a holder whose summary is listed is silent for its age; one no longer listed was dropped past drop_after_seconds,
// and from the look this host first missed it the time since adds to that. That clock is in memory only: a restart
// starts it again, so the patrol acts later, never sooner.
//
// Not touched: a paused work item (a person holds it), this host's own (its own patrol judges those), and one a
// session claimed (current_step "session": a person works it from a laptop that may sleep).
//
// Reach: the scheduler only; a step or task agent reaches no part of it.

import type { api } from '@polyforge/pf-core/contract';
import { ERROR_CODES } from '@polyforge/pf-core/contract';
import { asPfError, errorText } from '@polyforge/pf-core/errors';
import { parseDuration } from '@polyforge/pf-core/workflow';
import type { BuiltinRun } from './landingbatches.ts';

/** The handler's name (a Bundle schedule's run.builtin). */
export const BuiltinStallWatch = 'stall-watch';
/** How long a holder is silent before its work item goes back, when the schedule's params name no offline_after. */
export const DefaultOfflineAfterMs = 10 * 60_000;
/** The current_step a session claim writes: the work item is a person's, not a lane run's. */
export const SessionStep = 'session';

const pageLimit = 200;
const heldStatuses = ['running', 'wrapping'] as const;

/** The AIHub calls a look makes (the Cell's own client). */
export interface StallWatchHub {
  fleetLive(q: { project?: string }): Promise<api.FleetLive>;
  listWorkItemSummariesRaw(f: { project?: string; status?: string; limit?: number; after?: string }): Promise<Buffer | null>;
  getWorkItem(idOrSlug: string): Promise<api.WorkItem>;
  forceEndSession(workItem: string, reason: string, holderOffline?: api.HolderOffline): Promise<void>;
}

export interface StallWatchDeps {
  hub: StallWatchHub;
  /** this host's machine id: its own work items are not this patrol's */
  machineID(): string;
  log(line: string): void;
  now?(): number;
}

interface HeldRow {
  id: string;
  slug: string;
  session_machine?: string;
  session_fingerprint?: string;
}

/** currentStep: the step a work item's current_step attr names ('' when none). */
export function currentStep(wi: Pick<api.WorkItem, 'attrs'>): string {
  const cs = wi.attrs?.['current_step'];
  if (cs === null || typeof cs !== 'object' || Array.isArray(cs)) return '';
  const step = (cs as Record<string, unknown>)['step'];
  return typeof step === 'string' ? step : '';
}

/** stallWatch: the handler; one run looks at run.project once. Reads are sequential (one AIHub request at a time). */
export function stallWatch(d: StallWatchDeps): (run: BuiltinRun) => Promise<void> {
  const missedSince = new Map<string, number>();
  const now = d.now ?? Date.now;
  return async (run) => {
    const after = parseDuration(run.params['offline_after'] ?? '') ?? DefaultOfflineAfterMs;
    const live = await d.hub.fleetLive({ project: run.project });
    const t = now();
    const listed = new Map<string, number>();
    for (const m of live.machines ?? []) listed.set(m.machine_id, m.age_seconds * 1000);
    for (const id of listed.keys()) missedSince.delete(id);
    const missed = new Set<string>();
    const silence = (machine: string): number => {
      const age = listed.get(machine);
      if (age !== undefined) return age;
      missed.add(machine);
      let since = missedSince.get(machine);
      if (since === undefined) missedSince.set(machine, (since = t));
      return live.drop_after_seconds * 1000 + (t - since);
    };
    const self = d.machineID();
    for (const status of heldStatuses) {
      for (const row of await held(d.hub, run.project, status)) {
        const machine = row.session_machine ?? '';
        if (machine === '' || machine === self || !row.session_fingerprint) continue;
        const quiet = silence(machine);
        if (quiet < after) continue;
        const wi = await d.hub.getWorkItem(row.id);
        if (currentStep(wi) === SessionStep) continue;
        const name = row.slug || row.id;
        const reason = `stall-watch: machine ${machine} holding it has been silent for ${Math.floor(quiet / 1000)} s or more`;
        try {
          await d.hub.forceEndSession(row.id, reason, { expect_machine: machine, session_fingerprint: row.session_fingerprint });
          d.log(`daemon: stall-watch: ${name} back to ready (${reason})`);
        } catch (err) {
          const pe = asPfError(err);
          if (pe === null || (pe.code !== ERROR_CODES.ErrCoreConflict && pe.code !== ERROR_CODES.ErrCoreGone)) throw err;
          d.log(`daemon: stall-watch: ${name} stays: AIHub refused (${errorText(err)})`);
        }
      }
    }
    for (const id of [...missedSince.keys()]) if (!missed.has(id)) missedSince.delete(id);
  };
}

async function held(hub: StallWatchHub, project: string, status: string): Promise<HeldRow[]> {
  const rows: HeldRow[] = [];
  let after = '';
  for (;;) {
    const raw = await hub.listWorkItemSummariesRaw({ project, status, limit: pageLimit, ...(after !== '' ? { after } : {}) });
    const page = JSON.parse(raw === null ? '{}' : raw.toString('utf8')) as { items?: HeldRow[] | null; next_cursor?: string };
    rows.push(...(page.items ?? []));
    after = page.next_cursor ?? '';
    if (after === '') return rows;
  }
}
