// What a switch looks like from stage 1 besides the transition record: whether to accept the seed stage 0 offers
// (CONTRACT §I1.16.2 step 3), and how a CLI that asked for a switch learns its outcome after the supervisor it asked
// has exited 75 (§I1.22 obligation 9: poll boot-state.json's lastOutcome for the transition id).
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { newer, versionParts } from './common.mjs';
import { hubSnapshotFits, refuseUnsettledHub } from './hub.mjs';
import { readBootState } from './transition.mjs';

/**
 * Why stage 1 declines the seed candidate `seed` stage 0 offers to `self` (a reason code), or null to accept it. A
 * declined seed is offered again at the next start (§I1.16.2): the reasons are conditions that may pass by then.
 */
export async function seedRefusal(location, self, seed) {
  // Stage 0 passes the seed's signed version, which never has a v prefix or build metadata (envelope.mjs syntax).
  if (!seed || typeof seed.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(seed.version) ||
      !versionParts(seed.version) || !newer(seed.version, self.version)) return 'seed-not-newer';
  if (!existsSync(join(location.releases, seed.id, 'bin/pf'))) return 'seed-missing';
  try { refuseUnsettledHub(location); } catch (error) { return error.message; }
  if (!await hubSnapshotFits(location).catch(() => false)) return 'aihub-snapshot-space';
  return null;
}

// Long enough for stage 0's READY cap (1800 s) and stable period (15 s) plus a rollback's own start.
export const outcomeWaitMs = 2100_000;

/**
 * Waits until boot-state.json's lastOutcome names `transition` (stage 0 writes it at the commit, the rollback or the
 * refusal). For a rollback it then waits (≤ settleMs) until the release it rolled back to serves again, so the notes
 * that release REASONs (aihub-restore-required) are in. Resolves the outcome, or undefined after `ms`.
 */
export async function waitOutcome(location, transition, { ms = outcomeWaitMs, settleMs = 300_000, pollMs = 250 } = {}) {
  const end = Date.now() + ms;
  let outcome;
  while (Date.now() < end) {
    outcome = readBootState(location)?.lastOutcome;
    if (outcome?.transition === transition) break;
    outcome = undefined;
    await delay(pollMs);
  }
  if (!outcome || outcome.outcome === 'upgraded' || outcome.outcome === 'reverted' || outcome.outcome === 'fallback') return outcome;
  const settled = Date.now() + settleMs;
  while (Date.now() < settled) {
    const state = readBootState(location);
    if (state?.running?.id === outcome.from?.id && state.running.ready === true) return state.lastOutcome ?? outcome;
    await delay(pollMs);
  }
  return readBootState(location)?.lastOutcome ?? outcome;
}

/** An upgrade's answer in the dev.25 shape (I4) from a switch outcome. */
export function upgradeAnswer(outcome, from, to) {
  if (outcome?.outcome === 'upgraded') return { status: 'upgraded', version: to.version };
  if (outcome?.outcome === 'rolled-back' || outcome?.outcome === 'rejected') {
    const held = Array.isArray(outcome.notes) && outcome.notes.includes('aihub-restore-required');
    return { status: 'rolled-back', version: from.version, reason: held ? 'aihub-restore-required' : outcome.reason ?? 'switch-failed' };
  }
  return { status: 'recovery-required', version: from.version, reason: 'switch-outcome-unknown' };
}
