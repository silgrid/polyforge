import { decode, api, cli as clic } from '@polyforge/contract/host';
import { checkVersionTicket, openVersionTickets, type VersionCheck } from '@polyforge/host';
import { releasePlanOf, releaseTicketDraft, renderGateSection, setPlanEntries, stampOf } from '@polyforge/contract/host';

import type { CliContext } from '../../kernel/context.ts';
import { diagnosticString } from '@polyforge/kernel';
import { OptString, parseCommandArgs, subFlags } from '../../kernel/flag.ts';
import { finishRead, printJSON } from '../../render/index.ts';
import { displayName } from '../../shared/wi.ts';
import { fileReleaseConfirm, reasonErr } from '@polyforge/workitem';
import { renderWIDetail } from './render.ts';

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
  if (p.cutoff.isSet && p.cutoff.val !== '' && stampOf(p.cutoff.val) === null) throw new Error(`file release: --cutoff ${diagnosticString(p.cutoff.val)} is not an RFC 3339 time with a zone (e.g. 2026-12-10T00:00:00Z)`);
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
  finishRead(cli, raw, source => decode(clic.WIView, source), (wi) => {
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
  finishRead(cli, raw, source => decode(clic.WIView, source), (v) => {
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
    const c = await checkVersionTicket(ctx.hub, ref, now);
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
  finishRead(cli, r.raw, source => decode(clic.WIView, source), (v) => cli.stdout.write(`已确认发版：${displayName(v.slug, v.id)}（绑定发版车道，转为就绪）\n`));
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
  finishRead(cli, raw, source => decode(clic.WIView, source), (v) => cli.stdout.write(`已豁免已知红：${displayName(v.slug, v.id)}，到 ${until.value} 为止（只对发版生效）\n`));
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
      throw new Error(`file release: expected new|plan|check|confirm|waive (see \`pf help file\`)${sub === undefined ? '' : `, not ${diagnosticString(sub)}`}`);
  }
}
