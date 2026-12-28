import { errorText } from '@polyforge/kernel';
import type { createMailbox } from '@polyforge/messaging';
import { capsuleDir, type Run, type Snapshot } from '../index.ts';
import { ownerPaused } from './card-facts.ts';
import { completeRun, dropRepos, wrapsUp } from './completion.ts';
import type { Link } from './connect.ts';

export const unmapped = (project: string) => `Project ${project} is not mapped on this machine`;
// The letters stay in the project's butler box, so a later run here still takes them.
export const neverOpened = '这张票在这台主机上没能开跑；它再在这里跑时，信会交给票管家';

export function cleanupEndedTicket(mailbox: Pick<ReturnType<typeof createMailbox>, 'expireTicket'>, hub: string,
  event: Run | { wi: string; removed: true }, log: (line: string) => void) {
  if ('removed' in event || (event.status !== 'done' && event.status !== 'fail')) return;
  void mailbox.expireTicket({ hub, project: event.lane.project }, event.wi).catch(error => log(errorText(error)));
}

export function ticketProgress({ c, station, root, guard, claims, projects }: Link) {
  const { hub: client, profile: hub } = c;
  const { mailbox, log } = station;
  const machine = c.cfg.machineID;
  // Push and close failures live in memory: after a restart the next retry failure records them again.
  const finishFailures = new Map<string, string>();
  const pushFailed = (wi: string, reason: string) => { finishFailures.set(wi, `推送失败：${reason}`); };
  const pushSucceeded = (wi: string) => { if (finishFailures.get(wi)?.startsWith('推送失败：')) finishFailures.delete(wi); };
  const markWrapping = async (wi: string) => {
    const id = claims.sessionID(wi);
    if (id) await client.sessionEnd(wi, { session_id: id, status: 'wrapping' });
  };
  const pausedFingerprints = new Map<string, string>();
  async function verifyHolder(wi: string, id: string, pausing = false) {
    const holder = await client.sessionVerify(wi, id);
    if (holder.matches && holder.current_fingerprint && (pausing || holder.clean_pause)) {
      pausedFingerprints.set(wi, holder.current_fingerprint);
    } else pausedFingerprints.delete(wi);
    return holder;
  }
  const lost = (wi: string, project: string, reason?: string) => mailbox.expireTicket({ hub, project }, wi, reason).catch(error => log(errorText(error)));
  /** Takes back the session of a run that goes on: AIHub refuses its pushes while the ticket is paused there. */
  async function attach(wi: string) {
    if (await mayAttach(wi)) await client.sessionAttach(wi, { work_item_id: wi, session_id: claims.sessionID(wi)!, machine_id: machine });
  }
  async function mayAttach(wi: string) {
    const id = claims.sessionID(wi);
    if (!id) return false;
    const holder = await client.sessionVerify(wi, id);
    return holder.matches && holder.status === 'paused' && !holder.clean_pause;
  }
  /** Nothing waits for it, and no close fails with it: the next start takes what is left. */
  const dropClones = (wi: string) => void dropRepos(capsuleDir(root, wi), log).catch(error => log(`${wi}: repos/ not removed: ${errorText(error)}`));
  /** Statistics: a summary that cannot be written holds back no stop. */
  const summarizeFailure = (run: Run, reason: string) => completeRun(client, machine, root, run, guard.ledger(run.wi),
    { status: 'failed', reason: reason.slice(0, 1000), reason_kind: 'other' })
    .catch(error => log(`Run summary of ${run.wi}: ${errorText(error)}`));
  async function report(run: Run, draftReason?: string) {
    const id = claims.sessionID(run.wi);
    if (!id) {
      if (run.status === 'done') dropClones(run.wi);
      return;
    }
    if (draftReason) {
      await client.sessionEnd(run.wi, { session_id: id, status: 'draft', note: draftReason });
      claims.forget(run.wi);
      finishFailures.delete(run.wi);
    } else if (run.status === 'active') {
      // Failing now, the next claim check does it.
      if (guard.ledger(run.wi).at(-1)?.change.kind === 'run.resumed') await attach(run.wi).catch(error => log(`Session of ${run.wi}: ${errorText(error)}`));
      if (wrapsUp(run.step, (run.lane as Snapshot).header.steps)) await markWrapping(run.wi);
      if (run.step) await client.writeAttrs(run.wi, { key: 'current_step', value: { step: run.step, machine, since: new Date().toISOString() } })
        .catch(error => log(`Current step of ${run.wi}: ${errorText(error)}`));
    } else if (run.status === 'needs_owner') {
      const clean = ownerPaused(guard, run);
      if (!clean && !c.plan().projects().includes(run.lane.project)) {
        await client.sessionEnd(run.wi, { session_id: id, status: 'parked', note: unmapped(run.lane.project) });
      } else {
        // The hub never pauses a work item once its wrap report started: it stays wrapping while a person answers.
        const { status } = await verifyHolder(run.wi, id, clean);
        if (status !== 'wrapping' && !(clean && status === 'paused')) {
          await client.sessionEnd(run.wi, { session_id: id, status: 'paused', clean_pause: clean });
        }
      }
    } else {
      const status = run.status === 'done' ? 'done' : 'failed';
      try {
        if (status === 'done') {
          await client.sessionEnd(run.wi, { session_id: id, status: 'wrapping' });
          await completeRun(client, machine, root, run, guard.ledger(run.wi));
        } else {
          const last = guard.ledger(run.wi).at(-1)!.change;
          await summarizeFailure(run, last.kind === 'decision' ? last.why : '');
        }
        await client.sessionEnd(run.wi, { session_id: id, status, clean_pause: false });
        await claims.forget(run.wi);
        finishFailures.delete(run.wi);
      } catch (error) {
        finishFailures.set(run.wi, `关票失败：${errorText(error)}`);
        throw error;
      }
      if (status === 'done') dropClones(run.wi);
    }
    station.sources.progress(hub, run.wi, { step: run.step, round: run.round, status: run.status });
    // A closed ticket can unblock the next one.
    if (run.status === 'done' || run.status === 'fail') void projects.rowFor(run.lane.project)?.driver.refresh();
  }
  return { report, finishFailures, pushFailed, pushSucceeded, pausedFingerprints, markWrapping, verifyHolder, lost, attach, mayAttach };
}
