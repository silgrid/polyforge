// @polyforge/pf-core/release — the release gate's reads and writes against AIHub: gathering a version ticket's
// inputs (its milestone's work items, the batches, known reds and rehearsals of its branch, the run notes, the tickets its
// rulings name), judging them (workflow/releasegate.ts) and recording the answer on the ticket. The CLI uses it; only a
// machine-signed client records the freeze and the report attrs.
//
// Every write is guarded by what it read: the report section is rewritten only when its findings changed, a status
// move is a compare-and-set on the status read, the freeze is fenced on the ticket's milestone. Hosts judging at
// once therefore change a ticket once.

import { api, decode, GoRawJSON, wistatus } from '../contract/index.ts';
import type { AihubClient } from '../aihub/client.ts';
import { AihubError } from '../aihub/client.ts';
import type { WorkItemFilter } from '../aihub/types.ts';
import { trimSpace } from '../gostd/text.ts';
import {
  BatchAttr, KnownRedAttr, RehearsalAttr, ReleaseAttr, ReleaseGateAttr, ReleaseGateHeading, TerminalStatuses, cutoffDecision, evaluateReleaseGate, manualChecksOf,
  releasePlanOf, releaseTicketDraft, renderGateSection, replaceGateSection, rulingsOf,
  type GateNote, type GateResult, type GateWorkItem, type ReleasePlan,
} from '../workflow/releasegate.ts';

/** The AIHub calls the release gate makes. */
export type ReleaseHub = Pick<AihubClient,
  'getWorkItem' | 'listWorkItemsFilteredRaw' | 'listNotesRaw' | 'workItemNotesRaw' | 'patchWorkItem' |
  'transitionWorkItem' | 'createWorkItemIdempotent' | 'writeAttrs'>;

/** The idempotency key's head of a version ticket filed by a host (unchanged since schedules filed it, so none is filed twice). */
export const VersionTicketKey = 'schedule:release-ticket';
/** Statuses a work item is still in preparation or in flight in. */
const OpenStatuses = ['draft', 'needs_owner', 'ready', 'running', 'paused', 'parked', 'wrapping'];
const listPage = 1000;
/** The priority a ticket holding a release back is raised to (never lowered). */
const BlockerPriority = 'high';
const atLeastHigh = new Set(['high', 'urgent']);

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

/** Every unresolved note of the milestone in the project, every page followed. */
async function unresolvedNotes(hub: Pick<ReleaseHub, 'listNotesRaw'>, project: string, milestone: string): Promise<GateNote[]> {
  const out: GateNote[] = [];
  let after = '';
  for (;;) {
    const p = decode(api.RunNotesList, ((await hub.listNotesRaw({ project, milestone, state: 'unresolved', after })) ?? Buffer.from('{}')).toString('utf8'));
    for (const n of p?.notes ?? []) out.push({ id: n.id, work_item_id: n.work_item_id, title: n.title, state: n.state });
    if (!p?.next_cursor) return out;
    after = p.next_cursor;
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
  milestoneItems: api.WorkItem[];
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
  let notes: GateNote[] | null = null;
  try {
    notes = milestone === '' ? [] : await unresolvedNotes(hub, project, milestone);
  } catch {
    notes = null;
  }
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
    unresolvedNotes: notes,
    notesOf: (wi) => notesBy.get(wi) ?? null,
    statusOf: (r) => statuses.get(r) ?? null,
    branch,
    now,
  });
  return { ticket, plan, result, milestoneItems };
}

/** The report section's findings: its body without the first line (the time it was checked). */
function findingsOf(content: string): string {
  const lines = content.split('\n');
  const i = lines.findIndex((l) => trimSpace(l) === ReleaseGateHeading);
  if (i < 0) return '';
  let j = i + 1;
  while (j < lines.length && !/^#{1,2} /.test(trimSpace(lines[j]!))) j++;
  return trimSpace(lines.slice(i + 1, j).join('\n')).split('\n').slice(1).join('\n').trim();
}

/** What recordGateAnswer did, for a log line. */
export interface GateWrites {
  report: boolean;
  moved: string;
  raised: string[];
  frozen: boolean;
  problems: string[];
}

/**
 * Records a check on its ticket: the report section when its findings changed, draft → needs_owner when items 1–5
 * pass (needs_owner → draft when they no longer do), the milestone's unfinished tickets raised to high once, and —
 * with a machine-signed client (signed) — the freeze the first time the milestone is finished and the report attrs.
 * A refused write is named in problems; the others still go.
 */
export async function recordGateAnswer(hub: ReleaseHub, c: VersionCheck, nowISO: string, signed: boolean): Promise<GateWrites> {
  const w: GateWrites = { report: false, moved: '', raised: [], frozen: false, problems: [] };
  const t = c.ticket;
  if (TerminalStatuses.includes(t.status) || c.plan === null) return w;
  const body = renderGateSection(c.result, nowISO);
  const content = t.content ?? '';
  const fresh = replaceGateSection(content, body);
  const changed = findingsOf(fresh) !== findingsOf(content) || !content.includes(ReleaseGateHeading);
  const move = t.bundle_name ? null
    : t.status === 'draft' && c.result.pass ? { from: 'draft', to: 'needs_owner', note: '发版门禁第 1–5 项通过，等维护者确认发版' }
      : t.status === 'needs_owner' && !c.result.pass ? { from: 'needs_owner', to: 'draft', note: '发版门禁又有不通过的项' }
        : null;
  try {
    if (changed && move !== null && move.from === 'draft') {
      await hub.patchWorkItem(t.id, { content: fresh, transition: move });
      w.report = true;
      w.moved = move.to;
    } else {
      if (changed) {
        await hub.patchWorkItem(t.id, { content: fresh });
        w.report = true;
      }
      if (move !== null) {
        await hub.transitionWorkItem(t.id, move);
        w.moved = move.to;
      }
    }
  } catch (err) {
    w.problems.push(`${t.slug}: ${(err as Error).message}`);
  }
  if (!signed) return w;
  const prior = (t.attrs?.[ReleaseGateAttr] ?? {}) as { raised?: unknown };
  const raisedBefore = new Set(Array.isArray(prior.raised) ? prior.raised.filter((x): x is string => typeof x === 'string') : []);
  for (const it of c.milestoneItems) {
    if (it.id === t.id || TerminalStatuses.includes(it.status) || raisedBefore.has(it.id) || atLeastHigh.has(it.priority)) continue;
    try {
      await hub.patchWorkItem(it.id, { priority: BlockerPriority });
      w.raised.push(it.slug);
      raisedBefore.add(it.id);
    } catch (err) {
      w.problems.push(`${it.slug}: ${(err as Error).message}`);
    }
  }
  const rel = (t.attrs?.[ReleaseAttr] ?? {}) as Record<string, unknown>;
  if (c.result.milestoneFinished && c.plan.frozen_at === undefined) {
    try {
      await hub.writeAttrs(t.id, { key: ReleaseAttr, value: new GoRawJSON(JSON.stringify({ ...rel, frozen_at: nowISO })), if: { 'release.milestone': new GoRawJSON(JSON.stringify(c.plan.milestone)) } });
      w.frozen = true;
    } catch (err) {
      w.problems.push(`${t.slug} frozen_at: ${(err as Error).message}`);
    }
  }
  const gate = { pass: c.result.pass, blockers: c.result.blockers, raised: [...raisedBefore].sort() };
  if (JSON.stringify(t.attrs?.[ReleaseGateAttr] ?? null) !== JSON.stringify(gate)) {
    try {
      await hub.writeAttrs(t.id, { key: ReleaseGateAttr, value: new GoRawJSON(JSON.stringify(gate)) });
    } catch (err) {
      w.problems.push(`${t.slug} ${ReleaseGateAttr}: ${(err as Error).message}`);
    }
  }
  return w;
}

/** The project's version tickets still in preparation (draft or needs_owner, unbound). */
export async function preparingVersionTickets(hub: Pick<ReleaseHub, 'listWorkItemsFilteredRaw'>, project: string): Promise<api.WorkItem[]> {
  const out: api.WorkItem[] = [];
  for (const status of ['draft', 'needs_owner']) {
    for (const w of await listAll(hub, { project, status })) if (releasePlanOf(w.attrs).plan !== null && !w.bundle_name) out.push(w);
  }
  return out;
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
 * Files the version ticket of every milestone an open work item of the project names and no version ticket covers
 * yet (one that was canceled or finished counts: a milestone is versioned once). Idempotent per milestone, so hosts
 * filing at once file one. Answers the milestones filed.
 */
export async function fileMissingVersionTickets(hub: ReleaseHub, project: string): Promise<string[]> {
  const milestones = new Set<string>();
  for (const status of OpenStatuses) {
    for (const w of await listAll(hub, { project, status })) {
      if (w.milestone && w.milestone !== '' && releasePlanOf(w.attrs).plan === null) milestones.add(w.milestone);
    }
  }
  const filed: string[] = [];
  for (const m of [...milestones].sort()) {
    if ((await listAll(hub, { project, attrs: [`release.milestone:${m}`] })).length > 0) continue;
    const d = releaseTicketDraft(m);
    const { created } = await hub.createWorkItemIdempotent({
      project, goal: d.goal, content: d.content, milestone: m, attrs: d.attrs, idempotency_key: `${VersionTicketKey}:${m}`,
    } as Parameters<ReleaseHub['createWorkItemIdempotent']>[0], wistatus.SourceButler);
    if (created) filed.push(m);
  }
  return filed;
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
