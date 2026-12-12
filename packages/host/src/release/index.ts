// packages/host/src/release — the release gate's reads against AIHub: gathering a version ticket's inputs (its
// milestone's work items, the batches, known reds and rehearsals of its branch, the run notes of tickets with manual
// checks, the tickets its rulings name) and judging them (workflow/releasegate.ts). The CLI uses it.

import { api, decode } from '../../../contract/index.ts';
import type { AihubClient } from '../../../pf-core/src/aihub/client.ts';
import { AihubError } from '../../../pf-core/src/aihub/client.ts';
import type { WorkItemFilter } from '../../../pf-core/src/aihub/types.ts';
import {
  BatchAttr, KnownRedAttr, RehearsalAttr, TerminalStatuses, cutoffDecision, evaluateReleaseGate, manualChecksOf, releasePlanOf, rulingsOf,
  type GateNote, type GateResult, type GateWorkItem, type ReleasePlan,
} from '../../../pf-core/src/workflow/releasegate.ts';

/** The AIHub calls the release gate makes. */
export type ReleaseHub = Pick<AihubClient, 'getWorkItem' | 'listWorkItemsFilteredRaw' | 'workItemNotesRaw'>;

const listPage = 1000;

/** Every work item the filter selects, every page followed. */
export async function listAll(hub: Pick<ReleaseHub, 'listWorkItemsFilteredRaw'>, f: WorkItemFilter): Promise<api.WorkItem[]> {
  const out: api.WorkItem[] = [];
  let after = '';
  for (;;) {
    const raw = await hub.listWorkItemsFilteredRaw({ ...f, limit: listPage, after: after || undefined });
    const page = JSON.parse((raw ?? Buffer.from('{}')).toString('utf8')) as { items?: api.WorkItem[] | null; next_cursor?: string };
    out.push(...(page.items ?? []));
    if (!page.next_cursor) return out;
    after = page.next_cursor;
  }
}

function asGate(w: api.WorkItem): GateWorkItem {
  return { id: w.id, slug: w.slug, seq: w.seq, status: w.status, milestone: w.milestone, bundle_name: w.bundle_name, priority: w.priority, attrs: w.attrs, content: w.content ?? '' };
}

function isNotFound(err: unknown): boolean {
  return err instanceof AihubError && err.code === 'CORE-404';
}

/** A version ticket judged: its plan, the gate's answer and what was read for it. */
export interface VersionCheck {
  ticket: api.WorkItem;
  plan: ReleasePlan | null;
  result: GateResult;
}

/** Reads everything the gate judges a version ticket on, and judges it at now. */
export async function checkVersionTicket(hub: ReleaseHub, ref: string, now: number): Promise<VersionCheck> {
  const ticket = await hub.getWorkItem(ref);
  const { plan } = releasePlanOf(ticket.attrs, ticket.content ?? '');
  const project = ticket.project;
  const milestone = plan?.milestone ?? '';
  const branch = plan?.branch ?? '';
  const milestoneItems = milestone === '' ? [] : await listAll(hub, { project, milestone });
  const batches = branch === '' ? [] : await listAll(hub, { project, attrs: [`${BatchAttr}.branch:${branch}`] });
  const knownReds = branch === '' ? [] : await listAll(hub, { project, attrs: [`${KnownRedAttr}.branch:${branch}`] });
  const rehearsals = branch === '' ? [] : await listAll(hub, { project, attrs: [`${RehearsalAttr}.branch:${branch}`] });
  // the done tickets with manual checks: their content (a list row may carry none) and all their notes
  const items = milestoneItems.map(asGate);
  const notesBy = new Map<string, GateNote[] | null>();
  for (const it of items) {
    if (it.status !== 'done') continue;
    if (it.content === '' || it.content === undefined) it.content = (await hub.getWorkItem(it.id)).content ?? '';
    if (manualChecksOf(it.content).length === 0) continue;
    try {
      const l = decode(api.RunNotesList, ((await hub.workItemNotesRaw(it.id)) ?? Buffer.from('{}')).toString('utf8'));
      notesBy.set(it.id, (l?.notes ?? []).map((n) => ({ id: n.id, work_item_id: n.work_item_id, title: n.title, state: n.state })));
    } catch {
      notesBy.set(it.id, null);
    }
  }
  // the tickets the rulings name, each read once
  const statuses = new Map<string, string | null>();
  for (const r of rulingsOf(ticket.content ?? '')) {
    for (const m of r.matchAll(/(?:[A-Za-z0-9._-]+)?#[0-9]+/g)) {
      const ref0 = m[0];
      if (statuses.has(ref0)) continue;
      const full = ref0.startsWith('#') ? project + ref0 : ref0;
      try {
        statuses.set(ref0, (await hub.getWorkItem(full)).status);
      } catch (err) {
        if (!isNotFound(err)) throw err;
        statuses.set(ref0, null);
      }
    }
  }
  const result = evaluateReleaseGate({
    release: asGate(ticket),
    milestoneItems: items,
    batches: batches.map(asGate),
    knownReds: knownReds.map(asGate),
    rehearsals: rehearsals.map(asGate),
    notesOf: (wi) => notesBy.get(wi) ?? null,
    statusOf: (r) => statuses.get(r) ?? null,
    branch,
    now,
  });
  return { ticket, plan, result };
}

/** The project's open version tickets (any status but a terminal one): the ones a cutoff or a freeze reads. */
export async function openVersionTickets(hub: Pick<ReleaseHub, 'listWorkItemsFilteredRaw' | 'getWorkItem'>, project: string, milestone: string): Promise<api.WorkItem[]> {
  const out: api.WorkItem[] = [];
  for (const w of await listAll(hub, { project, attrs: [`release.milestone:${milestone}`] })) {
    if (TerminalStatuses.includes(w.status)) continue;
    out.push(w.content === null ? await hub.getWorkItem(w.id) : w);
  }
  return out;
}

/**
 * The milestone a work item filed (or moved) into milestone ends up in: past its version's cutoff, the version's next
 * milestone, else none; before the cutoff, with none set, or asked explicitly (afterCutoff), the milestone itself.
 */
export async function milestoneAfterCutoff(hub: Pick<ReleaseHub, 'listWorkItemsFilteredRaw' | 'getWorkItem'>, project: string, milestone: string, now: number, afterCutoff: boolean): Promise<{ milestone: string | null; redirected: boolean; cutoff_at: string }> {
  if (milestone === '' || afterCutoff) return { milestone, redirected: false, cutoff_at: '' };
  const plans = (await openVersionTickets(hub, project, milestone)).map((w) => releasePlanOf(w.attrs, w.content ?? '').plan).filter((p): p is ReleasePlan => p !== null);
  return cutoffDecision(milestone, plans, now, false);
}
