import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { LaneStep } from '@polyforge/contract';
import { CapsuleJSON, runnotes, type api, type CapsuleIdentity } from '@polyforge/contract/host';
import { project, RunSummarySchema, type Handoff, type LedgerEntry, type Run, type RunSummary, type Snapshot } from '../index.ts';
import type { AihubClient } from '@polyforge/hub';
import { removeRepos, unpushedWork } from '@polyforge/workspace';
import { git } from '../taskrepo/index.ts';

// A final review can still request rework or pause; only close-out needs wrapping for follow-up writes.
export function wrapsUp(step: string, steps: readonly LaneStep[]) {
  const last = steps.at(-1);
  return last?.run === 'session' && last.id === step && last.owes?.some(owe =>
    typeof owe === 'string' ? owe === 'file:artifacts/wrap.md' : 'file' in owe && owe.file === 'artifacts/wrap.md') === true;
}

async function markNotes(client: AihubClient, wi: string) {
  const { notes } = await client.workItemNotes(wi);
  const counts = { total: notes?.length ?? 0, by_kind: {} as Record<string, number>, by_state: {} as Record<string, number> };
  for (const note of notes ?? []) {
    const kind = runnotes.kindOf(note.kind);
    const { state } = kind && note.state === 'open'
      ? await client.markNote(wi, note.id, { state: runnotes.DEFAULT_MARK[kind], only_open: true }) : note;
    counts.by_kind[note.kind] = (counts.by_kind[note.kind] ?? 0) + 1;
    counts.by_state[state] = (counts.by_state[state] ?? 0) + 1;
  }
  return counts;
}

function dispatches(wi: string, dir: string, ledger: LedgerEntry[], lane: readonly LaneStep[]) {
  const file = join(dir, 'handoffs.jsonl');
  const handoffs = new Map<number, Handoff>();
  if (existsSync(file)) for (const line of readFileSync(file, 'utf8').split('\n').slice(0, -1)) {
    const row: Handoff = JSON.parse(line);
    handoffs.set(row.round, row);
  }
  const steps: RunSummary['steps'] = [];
  const infra_failures: RunSummary['infra_failures'] = [];
  const rewinds: RunSummary['rewinds'] = [];
  const review: RunSummary['review'] = { rounds: [], first_pass: null, fixup: { runs: 0, done: 0 } };
  const verification: RunSummary['verification'] = { rounds: [], first_red: null };
  let current: Run | undefined;
  let start: LedgerEntry | undefined;
  for (const entry of ledger) {
    const { at, change } = entry;
    const previous: Run | undefined = current;
    current = project(wi, previous, entry);
    const { round, step } = current;
    if (change.kind === 'decision' && previous && current.rework > previous.rework) {
      rewinds.push({ gate: previous.step, to_step: step, class: 'charged', at, reason: change.why.slice(0, 1000) });
    }
    if (change.kind === 'step.started') start = entry;
    if (start?.change.kind !== 'step.started') continue;
    const model = start.change.model ?? '';
    if (change.kind === 'step.ended' || change.kind === 'step.overtime') {
      infra_failures.push({ step, at: start.at, failure_cause: change.cause ?? change.kind, candidate: model });
      start = undefined;
    } else if (change.kind === 'step.handed_off') {
      const row = handoffs.get(round);
      if (!row) throw new Error(`Missing handoff for ${step}@${round}`);
      const status = row.status === 'ask' ? 'blocked' : row.status;
      const duration_s = Math.max(0, Math.floor((Date.parse(at) - Date.parse(start.at)) / 1000));
      steps.push({ step, round, dispatch: start.seq, status, started_at: start.at, ended_at: at, duration_s, model, usage: null });
      const metric = lane.find(s => s.id === step)?.metric;
      if (metric === 'review' && status !== 'blocked') {
        const verdict = row.header.verdict ?? (status === 'done' ? 'merge' : 'redo');
        if (verdict === 'merge' || verdict === 'fixup' || verdict === 'redo') {
          review.rounds.push({ round, verdict, blocking: null, non_blocking: null, classes: {}, acceptance: {} });
          review.first_pass ??= verdict === 'merge';
        }
      } else if (metric === 'fixup') {
        review.fixup.runs++;
        if (status === 'done') review.fixup.done++;
      } else if (metric === 'verification') {
        verification.rounds.push({ round, status, ran: null, reused: null });
        verification.first_red ??= status === 'fail';
      }
      start = undefined;
    }
  }
  return { steps, infra_failures, rewinds, review, verification };
}

export async function completeRun(client: AihubClient, machine: string, root: string, run: Run, ledger: LedgerEntry[]) {
  const { wi } = run;
  const dir = join(root, wi);
  const notes = await markNotes(client, wi);
  const item: api.WorkItemSummary = JSON.parse(String(await client.getWorkItemRaw(wi)));
  const identity: CapsuleIdentity = JSON.parse(readFileSync(join(dir, CapsuleJSON), 'utf8'));
  const first = identity.created_at ?? ledger[0].at;
  const { lane_pin: pin, header } = run.lane as Snapshot;
  const ended = ledger.at(-1)!.at;
  const history = dispatches(wi, dir, ledger, header.steps);
  const summary: RunSummary = {
    schema: RunSummarySchema, written_at: new Date().toISOString(),
    work_item: { id: wi, slug: item.slug, project: item.project },
    lane: { source: pin.source === 'workspace' ? 'workspace' : 'installed', name: pin.name, version: null,
      hash: pin.hash, max_rewinds: header.max_rework ?? 2 },
    capsule: { id: identity.capsule_id || `${wi}@${first}`, machine, first_claim_at: first,
      session_claimed_at: item.session_started_at ?? first, session_ended_at: ended },
    outcome: { status: 'done', reason: '', reason_kind: '' }, notes, ...history,
    events: { rewind: [], cancel: [], waive: [] },
    usage: { known_dispatches: 0, unknown_dispatches: history.steps.length,
      total: { input: 0, cache_read: 0, cache_write: 0, output: 0 }, by_step: {}, by_model: {} },
  };
  // The hub caps the entire summary at 64 KiB, even when individual arrays fit their schema bounds.
  summary.review.rounds.splice(50);
  summary.verification.rounds.splice(50);
  summary.rewinds.splice(200);
  summary.steps.splice(500);
  summary.infra_failures.splice(500);
  while (Buffer.byteLength(JSON.stringify(summary)) > 64 * 1024) {
    const longest = [summary.steps, summary.infra_failures, summary.rewinds].sort((a, b) => b.length - a.length)[0];
    longest.splice(Math.floor(longest.length / 2));
  }
  await client.writeRunSummary(wi, summary);
}

/** Deletes a closed ticket's repository clones, unless one of them holds work that is not pushed. Its records stay. */
export async function dropRepos(dir: string, log: (line: string) => void) {
  const reason = await unpushedWork(dir, git);
  if (reason) log(`${basename(dir)}: repos/ kept: ${reason}`);
  else await removeRepos(dir);
}
