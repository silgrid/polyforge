// The release gate's reads against AIHub: everything a version ticket is judged on.

import { api, decode } from '../../../contract/index.ts';
import { AihubError, type AihubClient, type WorkItemFilter } from '@polyforge/hub';
import { BatchAttr, KnownRedAttr, TerminalStatuses, cutoffDecision, evaluateReleaseGate, manualChecksOf, rulingsOf, type GateNote, type GateWorkItem } from '@polyforge/contract/host';
import { releasePlanOf, type GateResult, type ReleasePlan } from '../../../contract/index.ts';

export type ReleaseHub = Pick<AihubClient, 'getWorkItem' | 'listWorkItemsFilteredRaw' | 'workItemNotesRaw'>;

const listPage = 1000;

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

export interface VersionCheck {
  ticket: api.WorkItem;
  plan: ReleasePlan | null;
  result: GateResult;
}

export async function checkVersionTicket(hub: ReleaseHub, ref: string, now: number): Promise<VersionCheck> {
  const ticket = await hub.getWorkItem(ref);
  const { plan } = releasePlanOf(ticket.attrs, ticket.content ?? '');
  const project = ticket.project;
  const milestone = plan?.milestone ?? '';
  const branch = plan?.branch ?? '';
  const milestoneItems = milestone === '' ? [] : await listAll(hub, { project, milestone });
  const batches = branch === '' ? [] : await listAll(hub, { project, attrs: [`${BatchAttr}.branch:${branch}`] });
  const knownReds = branch === '' ? [] : await listAll(hub, { project, attrs: [`${KnownRedAttr}.branch:${branch}`] });
  // a list row may carry no content: a done ticket without it is read again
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
  // each read once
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
    notesOf: (wi) => notesBy.get(wi) ?? null,
    statusOf: (r) => statuses.get(r) ?? null,
    branch,
    now,
  });
  return { ticket, plan, result };
}

/** The ones a cutoff or a freeze reads. */
export async function openVersionTickets(hub: Pick<ReleaseHub, 'listWorkItemsFilteredRaw' | 'getWorkItem'>, project: string, milestone: string): Promise<api.WorkItem[]> {
  const out: api.WorkItem[] = [];
  for (const w of await listAll(hub, { project, attrs: [`release.milestone:${milestone}`] })) {
    if (TerminalStatuses.includes(w.status)) continue;
    out.push(w.content === null ? await hub.getWorkItem(w.id) : w);
  }
  return out;
}

/**
 * Past its version's cutoff: the version's next milestone, else none. Before it, or with afterCutoff: the milestone
 * itself.
 */
export async function milestoneAfterCutoff(hub: Pick<ReleaseHub, 'listWorkItemsFilteredRaw' | 'getWorkItem'>, project: string, milestone: string, now: number, afterCutoff: boolean): Promise<{ milestone: string | null; redirected: boolean; cutoff_at: string }> {
  if (milestone === '' || afterCutoff) return { milestone, redirected: false, cutoff_at: '' };
  const plans = (await openVersionTickets(hub, project, milestone)).map((w) => releasePlanOf(w.attrs, w.content ?? '').plan).filter((p): p is ReleasePlan => p !== null);
  return cutoffDecision(milestone, plans, now, false);
}
