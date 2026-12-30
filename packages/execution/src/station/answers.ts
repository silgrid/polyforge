import { mkdirSync, readdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { GoRawJSON, PfError } from '@polyforge/kernel';
import { movesRun, speaking } from '@polyforge/workflow/host';
import { capsuleDir, returnedToDraft, type Run } from '../index.ts';
import { openParkDoor } from '../verbs/answer.ts';
import { ownerPaused } from './card-facts.ts';
import type { Link } from './connect.ts';
import { pendingOwnerAnswers } from './owner-answers.ts';
import type { ticketProgress } from './progress.ts';

export function ticketAnswers({ c, station, root, guard, claims, manual, tools, starts, projects, admission }: Link,
  { finishFailures, mayAttach }: ReturnType<typeof ticketProgress>) {
  const { hub: client, profile: hub } = c;
  const { mailbox } = station;
  /** The next claim checks out the hub's ledger and task refs and must not reuse claim.json. */
  async function setAside(wi: string) {
    await guard.discard(wi, () => {
      const dir = capsuleDir(root, wi), aside = `${dir}.quarantined.${Date.now()}`;
      mkdirSync(aside);
      // The ledger goes last: until then a restart finds the run and moves the rest.
      for (const name of [...readdirSync(dir).filter(name => name !== 'lane' && name !== 'ledger.jsonl'), 'ledger.jsonl']) renameSync(join(dir, name), join(aside, name));
    });
    finishFailures.delete(wi);
  }
  /** Kept first, so no failed start loses the owner's words. */
  async function answerParked(run: Run, text: string, by: string | undefined) {
    const { wi, lane: { project } } = run;
    const { status, slug } = await client.getWorkItem(wi);
    if (status !== 'ready') throw new PfError('DAEMON-409', '这张票已不在等开跑，可能被别的主机领走了，这句没有发出');
    const ack = await mailbox.answer({ hub, project }, run, text, by, true);
    starts.submit(wi, { project, slug: slug ?? wi, at: ack.at });
    await setAside(wi);
    station.sources.submitted(hub, project, wi);
    starts.launch({ wi, project, slug });
    return ack;
  }
  const keptAnswers = (wi: string, project: string) => mailbox.pending([`butler:${hub}/${project}`])
    .map(({ message }) => message).filter(message => message.from === 'owner' && message.ref?.wi === wi);
  async function answerMore(wi: string, text: string, by: string) {
    const project = starts.list().find(row => row.wi === wi)?.project ?? '';
    const first = keptAnswers(wi, project)[0]?.ref;
    if (!first) {
      const item = await client.getWorkItem(wi);
      // Refused before the hub makes the ticket ready: after that only a cancel would be left.
      if (item.status === 'parked') await claims.prepare(item);
      throw new PfError('DAEMON-409', `No step agent to wake for ${wi}`, new GoRawJSON(JSON.stringify({ reason: 'WAKE_BY_CLAIM' })));
    }
    return mailbox.answer({ hub, project }, { wi, step: first.step ?? '', round: 0, lane: { project }, status: 'needs_owner' }, text, by, true);
  }
  function parkOf(run: Run): 'parked' | 'paused' | undefined {
    if (run.awaiting === 'owner' && !claims.sessionID(run.wi)) return 'parked';
    return ownerPaused(guard, run) ? 'paused' : undefined;
  }
  async function answer(run: Run, text: string, by: string | undefined) {
    const park = parkOf(run);
    if (park === 'parked') return answerParked(run, text, by);
    if (park && !await mayAttach(run.wi)) throw new PfError('DAEMON-409', 'The paused session has not been released for resume');
    const ack = await mailbox.answer({ hub, project: run.lane.project }, run, text, by);
    if (run.status === 'needs_owner') await tools.resume(run.wi);
    return ack;
  }
  const answerWaiting = (wi: string, text: string) => inTurn(wi, async () => {
    const run = guard.list().find(row => row.wi === wi);
    if (!run && starts.list().some(row => row.wi === wi)) throw new PfError('DAEMON-409', '这张票正在重新开跑，这句没有发出');
    if (!run) return;
    if (!text.trim()) throw new PfError('CORE-400', 'Invalid message text.');
    if (run.awaiting !== 'owner') throw new PfError('DAEMON-409', '这张票没在等你，没有发出');
    admission(run.lane.project);
    const park = parkOf(run);
    if (park === 'paused' || (park && (await client.getWorkItem(wi)).status === 'parked')) await openParkDoor({ hub: client }, wi, park, false);
    return answer(run, text, undefined);
  });
  const answerTicket = (wi: string, text: string, by: string, wake: unknown) => inTurn(wi, async () => {
    if (!guard.list().some(run => run.wi === wi)) return answerMore(wi, text, by);
    const run = guard.get(wi);
    const park = parkOf(run);
    if (park && !wake) return { status: 'parked', at: '', kind: '', step: run.step, spawn_n: run.round, delivered: false, park, wake: park };
    if (park === 'parked' && wake !== park) throw new PfError('DAEMON-409', 'Expected a parked work item');
    if (park === 'paused' && wake !== park) throw new PfError('DAEMON-409', 'The paused session has not been released for resume');
    return answer(run, text, by);
  });
  async function resumePaused(wi: string) {
    if (manual.holds(wi)) {
      await manual.resume(wi);
      return { resumed: true, work_item_id: wi, outcome: 'session_attached' };
    }
    const run = guard.get(wi);
    if (run.awaiting === 'owner' && !claims.sessionID(wi)) throw new PfError('DAEMON-409', 'A parked work item requires a new claim');
    if (ownerPaused(guard, run)) {
      await openParkDoor({ hub: client }, wi, 'paused', false);
      if (!await mayAttach(wi)) throw new PfError('DAEMON-409', 'The paused session has not been released for resume');
    }
    if (run.status === 'needs_owner') await tools.resume(wi);
    return { resumed: run.status === 'needs_owner', work_item_id: wi, outcome: run.status === 'active' ? 'already_live' : run.status === 'needs_owner' ? 'attached' : 'closed' };
  }
  function ownerAnswerRecorded(wi: string) {
    const run = guard.list().find(row => row.wi === wi);
    if (!run) return;
    projects.rowFor(run.lane.project, run.wi)?.driver.ownerReady();
  }
  const answering = (wi: string) => pendingOwnerAnswers(root, wi).length > 0;
  const find = (wi: string) => guard.list().find(run => run.wi === wi);
  const { inTurn, speak } = speaking({ sessions: station.sessions, find, asks: run => !ownerPaused(guard, run), hear: ({ wi }, text) => answerWaiting(wi, text),
    rowOf: wi => projects.rowFor(find(wi)?.lane.project ?? '', wi),
    stoodAt: wi => find(wi)?.status === 'needs_owner' ? guard.ledger(wi).findLast(({ change }) => movesRun(change))!.seq : undefined,
    elsewhere(wi) {
      const run = find(wi);
      if (run ? returnedToDraft(run) : starts.list().some(row => row.wi === wi)) return run ? '这张票退回重新规划了，这句没有发出' : '这张票正在重新开跑，这句没有发出';
    } });
  return { inTurn, speak, setAside, keptAnswers, parkOf, answering, answer, answerWaiting, answerTicket, resumePaused, ownerAnswerRecorded };
}
