import { gatedReason, type LocalCardFacts } from '@polyforge/contract';
import type { api, cli } from '@polyforge/contract/host';
import { openerOf, runOpen } from '@polyforge/workflow/host';
import { returnedToDraft, startsOf, type Run } from '../index.ts';
import { localRunFacts, ownerPaused } from './card-facts.ts';
import type { Link } from './connect.ts';
import type { ticketMembers } from './members.ts';
import type { ticketProgress } from './progress.ts';

const active = (run: Run) => run.status === 'active';

export function ticketViews({ c, station, guard, claims, manual, starts, projects }: Link,
  { quotaWait }: ReturnType<typeof ticketMembers>, { pausedFingerprints, finishFailures }: ReturnType<typeof ticketProgress>) {
  const { profile: hub } = c;
  const { sessions, slots, mailbox } = station;
  const held = () => guard.list().filter(active);
  function activityRows() {
    return guard.list().filter(run => active(run) || (run.awaiting === 'owner' && claims.sessionID(run.wi))).map(run => {
      const session = run.session ? sessions.store.sessions.get(run.session) : undefined;
      const model = session?.requested?.model;
      const started = run.session && guard.ledger(run.wi).findLast(({ change }) =>
        change.kind === 'step.started' && change.session === run.session)?.at;
      return { wi: run.wi, state: active(run) ? 'running' : 'paused', step: run.step, round: startsOf(guard.ledger(run.wi), run.step), harness: session?.harness, step_started_at: started,
        model: model?.provider ? `${model.provider}/${model.id}` : model?.id, throttled: false,
        state_since: guard.ledger(run.wi).findLast(({ change: { kind } }) => active(run) ? kind === 'run.opened' || kind === 'run.resumed' : kind === 'decision')?.at,
        public: sessions.butlerPublic({ cell: hub, project: run.lane.project, wi: run.wi }) };
    });
  }
  function questions(): api.MachineQuestion[] {
    const newest = new Map(mailbox.ownerInbox({ unread: true }).flatMap(mail => {
      const wi = mail.hub === hub && mail.source !== 'system' && !mail.notice ? mail.ref?.wi : undefined;
      const run = wi && guard.list().find(row => row.wi === wi);
      if (!run || run.awaiting !== 'owner' || ownerPaused(guard, run)) return [];
      const options = (mail.options ?? []).toSorted((a, b) => Number(b.recommended ?? false) - Number(a.recommended ?? false));
      return [[run.wi, { id: mail.id, work_item: run.wi, text: mail.text, options: options.map(({ label }) => label) }] as const];
    }));
    return [...newest.values()];
  }
  function statusJobs(): cli.StatusJob[] {
    const jobs = activityRows().flatMap(job => {
      const run = guard.get(job.wi);
      if (job.state === 'paused' && !ownerPaused(guard, run)) return [];
      const id = run.session;
      const progress = id && sessions.progress(id);
      const slug = typeof run.lane.slug === 'string' ? run.lane.slug : undefined;
      return [{ work_item_id: job.wi, ...(slug && { slug }), status: job.state, candidate: job.model,
        session_fingerprint: job.state === 'paused' ? pausedFingerprints.get(job.wi) : undefined,
        ...(progress && { step_age_sec: progress.ageSec, last_work_ago_sec: progress.lastWorkAgoSec }) }];
    });
    return [...jobs,
      ...manual.list().map(row => ({ work_item_id: row.work_item_id, slug: row.slug, status: row.state === 'held' ? 'running' : row.state }))];
  }
  async function cardFacts(): Promise<LocalCardFacts> {
    const mapped = c.plan().projects();
    const questionRows = await mailbox.for({ kind: 'user' }, { hub, project: mapped[0] ?? '' }).inbox('owner', { unread: true });
    const questions = [...new Set(questionRows.flatMap(m => m.hub === hub && m.project !== undefined && m.ref?.wi ? [m.ref.wi] : []))];
    const gate = slots.gate.snapshot();
    return {
      runs: guard.list().flatMap(run => {
        const claimed = claims.sessionID(run.wi) !== undefined;
        if (!claimed && (!runOpen(run) || returnedToDraft(run))) return [];
        const opener = openerOf(run);
        const openerName = opener ? station.sessionNamed?.(opener)?.name : undefined;
        const waitingAt = gate.waiting.findIndex(row => row.wi === run.wi);
        const holder = waitingAt >= 0 ? gate.held.find(row => row.exclusive) : undefined;
        const ahead = waitingAt >= 0 && !holder ? gate.waiting.slice(0, waitingAt).find(row => row.exclusive) : undefined;
        const gated = holder ? gatedReason(holder, 'held') : ahead ? gatedReason(ahead, 'waiting') : undefined;
        return [localRunFacts(run, guard.ledger(run.wi), {
          claimed,
          projectMapped: mapped.includes(run.lane.project),
          ...(gated ? { gated } : {}),
          quota: quotaWait(run),
          butler: projects.rowFor(run.lane.project, run.wi)?.view(),
          ...(openerName ? { openerName } : {}),
          ...(finishFailures.has(run.wi) ? { finishReason: finishFailures.get(run.wi)! } : {}),
        })];
      }),
      manual: manual.list().map(row => ({ wi: row.work_item_id, project: row.project, slug: row.slug, state: row.state })),
      submitted: pendingStarts().map(({ at: _at, ...row }) => ({
        ...row,
        ...(claims.sessionID(row.wi) !== undefined ? { claimed: true } : {}),
      })),
      questions,
      queues: mapped.map(project => {
        const row = projects.rows.get(project), closed = projects.unread.get(project)?.reason ?? (row ? undefined : starts.refusal(project));
        return { project, ...(closed && { closed }), ...row?.driver.queue() };
      }),
    };
  }
  function pendingStarts() {
    const manually = new Set(manual.list().map(row => row.work_item_id));
    return starts.list().filter(row => !manually.has(row.wi));
  }
  function submittedJobs(): cli.SubmittedJob[] {
    return pendingStarts().flatMap(row => row.at !== undefined && row.slug !== undefined
      ? [{ work_item_id: row.wi, slug: row.slug, project: row.project, submitted_at: row.at, waiting_for_slot: row.waiting }] : []);
  }
  function pending() {
    const ids = new Set([...slots.waitingJobs(hub), ...claims.pending()]);
    for (const { driver } of projects.rows.values()) for (const wi of driver.claimable()) if (starts.submission(wi)) ids.add(wi);
    return ids.size;
  }
  return { held, activityRows, questions, statusJobs, cardFacts, submittedJobs, pending };
}
