import { type api, ReleaseBundle, releasePlanOf, releaseTicketDraft, setPlanEntries, stampOf } from '@polyforge/contract/host';
import { diagnosticString } from '@polyforge/kernel';
import type { Op, WorkContext } from '../context.ts';
import { displayName } from './ops.ts';

type VersionCheck = Awaited<ReturnType<WorkContext['versionCheck']>>;

export interface ReleasePlanSet {
  branch?: string;
  cutoff_at?: string;
  next?: string;
}

export function checkPlanSet(set: ReleasePlanSet): ReleasePlanSet {
  if (set.cutoff_at && stampOf(set.cutoff_at) === null) throw new Error(`file release: --cutoff ${diagnosticString(set.cutoff_at)} is not an RFC 3339 time with a zone (e.g. 2026-12-10T00:00:00Z)`);
  return set;
}

export interface FileReleaseNewInput {
  project: string;
  milestone: string;
  set: ReleasePlanSet;
  openVersionTickets(hub: WorkContext['hub'], project: string, milestone: string): Promise<api.WorkItem[]>;
}

export const fileReleaseNew: Op<FileReleaseNewInput, Buffer | null> = async (ctx, { project, milestone, set, openVersionTickets }) => {
  const open = await openVersionTickets(ctx.hub, project, milestone);
  if (open.length > 0) throw new Error(`file release new: milestone ${milestone} has its version ticket already: ${open.map((w) => displayName(w.slug, w.id)).join(', ')}`);
  const d = releaseTicketDraft(milestone);
  return ctx.hub.createWorkItem({ project, goal: d.goal, content: setPlanEntries(d.content, checkPlanSet(set)), milestone, attrs: d.attrs });
};

export const fileReleasePlan: Op<{ ref: string; set: ReleasePlanSet }, Buffer | null> = async (ctx, { ref, set }) => {
  const wi = await ctx.hub.getWorkItem(ref);
  if (releasePlanOf(wi.attrs).plan === null) throw new Error(`file release plan: ${ref} is no version ticket (it carries no release attrs)`);
  const content = setPlanEntries(wi.content ?? '', set);
  const { problems } = releasePlanOf(wi.attrs, content);
  if (problems.length > 0) throw new Error(`file release plan: ${problems.join('; ')}`);
  return ctx.hub.patchWorkItem(wi.id, { content });
};

/**
 * A maintainer's release confirmation: the gate is judged again, then the release lane bound and needs_owner → ready in
 * one PATCH. While an item fails, or the ticket does not wait on it, only the report is answered.
 */
export const fileReleaseConfirm: Op<{ ref: string; now: number }, { check: VersionCheck; raw: Buffer | null }> = async (ctx, { ref, now }) => {
  const check = await ctx.versionCheck(ctx.hub, ref, now);
  if (check.plan === null) throw new Error(`file release confirm: ${ref} is no version ticket (it carries no release attrs)`);
  if (!check.result.pass || check.ticket.status !== 'needs_owner') return { check, raw: null };
  const raw = await ctx.hub.patchWorkItem(check.ticket.id, {
    bundle_name: ReleaseBundle,
    transition: { from: 'needs_owner', to: 'ready', note: '维护者确认发版' },
  });
  return { check, raw: raw ?? Buffer.alloc(0) };
};
