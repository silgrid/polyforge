// release.ts — `pf file release`: a milestone's version ticket, its plan, its gate and its confirmation, and a known
// red's waiver.
//
//	pf file release new --project P --milestone M [--branch B] [--cutoff T] [--next N]
//	pf file release plan <id> [--branch B] [--cutoff T] [--next N]
//	pf file release check <id>
//	pf file release confirm <id>
//	pf file release waive <fix-id> --reason R --until T
//
// A version ticket stays unbound until a maintainer confirms it: the confirmation binds the release lane and moves
// the ticket from needs_owner to ready in one write (AIHub refuses any other way). check judges the gate and writes
// nothing. A step agent cannot run any of it: `pf file` is a data verb the step
// token is refused.

import { api, cli as clic } from '../../../../contract/index.ts';
import { goQuote } from '@polyforge/pf-core/gostd';
import { checkVersionTicket, openVersionTickets, type VersionCheck } from '../../../../host/src/release/index.ts';
import { releasePlanOf, releaseTicketDraft, renderGateSection, ReleaseBundle, setPlanEntries, stampOf } from '../../../../contract/index.ts';

import type { CliContext } from '../../../../../apps/pf/src/kernel/context.ts';
import { OptString, parseCommandArgs, subFlags } from '../../../../../apps/pf/src/kernel/flag.ts';
import type { Op, RawJSON } from '../../../../../apps/pf/src/kernel/op.ts';
import { finishAs, printJSON } from '../../../../../apps/pf/src/render/index.ts';
import { displayName } from '../../../../../apps/pf/src/shared/wi.ts';
import { reasonErr } from './ops.ts';
import { renderWIDetail } from '../../../../../apps/pf/src/verbs/file/render.ts';

export const releaseUsage =
  'pf file release new --project P --milestone M [--branch B] [--cutoff T] [--next N]\n' +
  'pf file release plan <id> [--branch B] [--cutoff T] [--next N]\n' +
  'pf file release check <id>\n' +
  'pf file release confirm <id>\n' +
  'pf file release waive <fix-id> --reason R --until T';

/** The time the gate judges at, as RFC 3339 seconds. */
function iso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** fileReleaseCheck: the gate's answer on a version ticket now; nothing written. */
export const fileReleaseCheck: Op<{ ref: string; now: number }, VersionCheck> = async (ctx, { ref, now }) => checkVersionTicket(ctx.hub, ref, now);

/**
 * fileReleaseConfirm: a maintainer's release confirmation — the gate judged again, then the release lane bound and
 * needs_owner → ready in one PATCH. Refused, with the report, while an item fails or the ticket is not waiting on it.
 */
export const fileReleaseConfirm: Op<{ ref: string; now: number }, { check: VersionCheck; raw: RawJSON | null }> = async (ctx, { ref, now }) => {
  const check = await checkVersionTicket(ctx.hub, ref, now);
  if (check.plan === null) throw new Error(`file release confirm: ${ref} is no version ticket (it carries no release attrs)`);
  if (!check.result.pass || check.ticket.status !== 'needs_owner') return { check, raw: null };
  const raw = await ctx.hub.patchWorkItem(check.ticket.id, {
    bundle_name: ReleaseBundle,
    transition: { from: 'needs_owner', to: 'ready', note: '维护者确认发版' },
  });
  return { check, raw: raw ?? Buffer.alloc(0) };
};

function printReport(cli: CliContext, c: VersionCheck, now: number): void {
  cli.stdout.write(`${displayName(c.ticket.slug, c.ticket.id)} [${c.ticket.status}] ${c.ticket.goal}\n\n`);
  cli.stdout.write(renderGateSection(c.result, iso(now)) + '\n');
}

function planFlags(f: ReturnType<typeof subFlags>): { branch: OptString; cutoff: OptString; next: OptString } {
  const branch = new OptString();
  const cutoff = new OptString();
  const next = new OptString();
  f.var(branch, 'branch', 'the mainline the release ships from (the plan default: main)');
  f.var(cutoff, 'cutoff', 'the cutoff, RFC 3339 with a zone: after it a work item filed into the milestone goes to --next (empty clears it)');
  f.var(next, 'next', 'the milestone after this one (empty clears it)');
  return { branch, cutoff, next };
}

function planSet(p: { branch: OptString; cutoff: OptString; next: OptString }): { branch?: string; cutoff_at?: string; next?: string } {
  if (p.cutoff.isSet && p.cutoff.val !== '' && stampOf(p.cutoff.val) === null) throw new Error(`file release: --cutoff ${goQuote(p.cutoff.val)} is not an RFC 3339 time with a zone (e.g. 2026-12-10T00:00:00Z)`);
  const set: { branch?: string; cutoff_at?: string; next?: string } = {};
  if (p.branch.isSet) set.branch = p.branch.val;
  if (p.cutoff.isSet) set.cutoff_at = p.cutoff.val;
  if (p.next.isSet) set.next = p.next.val;
  return set;
}

async function runNew(cli: CliContext, args: string[]): Promise<void> {
  const f = subFlags(cli, 'file release new');
  const project = f.string('project', '', 'project name (required)');
  const milestone = f.string('milestone', '', 'the milestone this ticket versions (required)');
  const plan = planFlags(f);
  if (parseCommandArgs(f, args).length !== 0) throw new Error('file release new: takes flags only');
  if (project.value === '' || milestone.value === '') throw new Error('file release new: --project and --milestone are required');
  cli.bindProject(project.value);
  const ctx = await cli.opContext();
  const open = await openVersionTickets(ctx.hub, project.value, milestone.value);
  if (open.length > 0) throw new Error(`file release new: milestone ${milestone.value} has its version ticket already: ${open.map((w) => displayName(w.slug, w.id)).join(', ')}`);
  const d = releaseTicketDraft(milestone.value);
  const raw = await ctx.hub.createWorkItem({ project: project.value, goal: d.goal, content: setPlanEntries(d.content, planSet(plan)), milestone: milestone.value, attrs: d.attrs });
  finishAs(cli, raw, clic.WIView, (wi) => {
    cli.stdout.write('\n');
    renderWIDetail(cli.stdout, wi);
  });
}

async function runPlan(cli: CliContext, args: string[]): Promise<void> {
  const f = subFlags(cli, 'file release plan');
  const plan = planFlags(f);
  const rest = parseCommandArgs(f, args);
  if (rest.length !== 1) throw new Error('file release plan: expected exactly one version ticket');
  const ref = rest[0]!;
  cli.bindRef(ref);
  const set = planSet(plan);
  if (Object.keys(set).length === 0) throw new Error('file release plan: name at least one of --branch, --cutoff, --next');
  const ctx = await cli.opContext();
  const wi = await ctx.hub.getWorkItem(ref);
  if (releasePlanOf(wi.attrs).plan === null) throw new Error(`file release plan: ${ref} is no version ticket (it carries no release attrs)`);
  const content = setPlanEntries(wi.content ?? '', set);
  const { problems } = releasePlanOf(wi.attrs, content);
  if (problems.length > 0) throw new Error(`file release plan: ${problems.join('; ')}`);
  const raw = await ctx.hub.patchWorkItem(wi.id, { content });
  finishAs(cli, raw, clic.WIView, (v) => {
    cli.stdout.write('\n');
    renderWIDetail(cli.stdout, v);
  });
}

async function runCheck(cli: CliContext, args: string[], confirm: boolean): Promise<void> {
  const name = confirm ? 'confirm' : 'check';
  const f = subFlags(cli, 'file release ' + name);
  const rest = parseCommandArgs(f, args);
  if (rest.length !== 1) throw new Error(`file release ${name}: expected exactly one version ticket`);
  const ref = rest[0]!;
  cli.bindRef(ref);
  const ctx = await cli.opContext();
  const now = Date.now();
  if (!confirm) {
    const c = await fileReleaseCheck(ctx, { ref, now });
    if (c.plan === null) throw new Error(`file release check: ${ref} is no version ticket (it carries no release attrs)`);
    if (cli.json) printJSON(cli.stdout, JSON.stringify({ work_item: c.ticket.id, pass: c.result.pass, items: c.result.items, blockers: c.result.blockers, batch: c.result.batch }));
    else printReport(cli, c, now);
    if (!c.result.pass) throw new Error(`file release check: ${displayName(c.ticket.slug, c.ticket.id)}: the release gate does not pass (items ${c.result.items.filter((i) => !i.ok).map((i) => i.id).join(', ')})`);
    return;
  }
  let r;
  try {
    r = await fileReleaseConfirm(ctx, { ref, now });
  } catch (err) {
    throw cli.json ? err : reasonErr(err);
  }
  if (r.raw === null) {
    if (!cli.json) printReport(cli, r.check, now);
    if (!r.check.result.pass) throw new Error(`file release confirm: ${displayName(r.check.ticket.slug, r.check.ticket.id)}: the release gate does not pass — nothing confirmed`);
    throw new Error(`file release confirm: ${displayName(r.check.ticket.slug, r.check.ticket.id)} is ${r.check.ticket.status}, not needs_owner: a version ticket is confirmed once the gate has handed it over`);
  }
  finishAs(cli, r.raw, clic.WIView, (v) => cli.stdout.write(`已确认发版：${displayName(v.slug, v.id)}（绑定发版车道，转为就绪）\n`));
}

async function runWaive(cli: CliContext, args: string[]): Promise<void> {
  const f = subFlags(cli, 'file release waive');
  const reason = f.string('reason', '', 'why the release may go past this red (required)');
  const until = f.string('until', '', 'the waiver\'s end, RFC 3339 with a zone, later than now (required)');
  const rest = parseCommandArgs(f, args);
  if (rest.length !== 1) throw new Error('file release waive: expected exactly one fix ticket (the work item carrying the known red)');
  if (reason.value.trim() === '' || until.value === '') throw new Error('file release waive: --reason and --until are required');
  const ref = rest[0]!;
  cli.bindRef(ref);
  const ctx = await cli.opContext();
  let raw;
  try {
    raw = await ctx.hub.waiveKnownRed(ref, { reason: reason.value, until: until.value } as api.KnownRedWaive);
  } catch (err) {
    throw cli.json ? err : reasonErr(err);
  }
  finishAs(cli, raw, clic.WIView, (v) => cli.stdout.write(`已豁免已知红：${displayName(v.slug, v.id)}，到 ${until.value} 为止（只对发版生效）\n`));
}

/** `pf file release …`. */
export async function runRelease(cli: CliContext, args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  switch (sub) {
    case 'new':
      return runNew(cli, rest);
    case 'plan':
      return runPlan(cli, rest);
    case 'check':
      return runCheck(cli, rest, false);
    case 'confirm':
      return runCheck(cli, rest, true);
    case 'waive':
      return runWaive(cli, rest);
    default:
      throw new Error(`file release: expected new|plan|check|confirm|waive (see \`pf help file\`)${sub === undefined ? '' : `, not ${goQuote(sub)}`}`);
  }
}
