// cli.ts — the `pf file` verb (polyforge#286 dev.29 C1; Go:
// internal/polyforge/cli/verbs_aihub.go cmdFile, fileAnalysis*, fileDep,
// fileEdit, fileComment, fileShow). argv → local checks → op (ops.ts) →
// render (render.ts); create lives in create.ts. Each sub-action binds the
// project its reference names before the first Cell-scoped request and asks
// for the OpContext where Go first asks for a client.

import { api, cli as clic, decode, go, wistatus } from '@polyforge/pf-core/contract';
import { WrappedError } from '@polyforge/pf-core/errors';
import type { Verb } from '../../kernel/command.ts';
import type { CliContext } from '../../kernel/context.ts';
import { OptString, parseCommandArgs, StringList, subFlags } from '../../kernel/flag.ts';
import { goQuote } from '@polyforge/pf-core/gostd';
import type { RawJSON } from '../../kernel/op.ts';
import { finishAs } from '../../render/index.ts';
import { runCreate, scheduleAnalysisNotice } from './create.ts';
import { followupUsage, runFollowup } from './followup.ts';
import { runNote } from './note.ts';
import { releaseUsage, runRelease } from './release.ts';
import { readStdin, readValueOrStdin } from '../../shared/input.ts';
import { displayName } from '../../shared/wi.ts';
import { cutoffMilestone, fileAnalysisAnswer, fileAnalysisConfirm, fileAnalysisRedo, fileComment, fileDepAdd, fileDepList, fileDepRm, fileEdit, fileShow, reasonErr } from './ops.ts';
import { DepsView, renderComment, renderDeps, renderEvents, renderWIDetail } from './render.ts';
import { decodeLoose } from '../exec/shared.ts';

/** `pf help file` (Go cmdFile.Usage, byte for byte). */
export const fileUsage =
  'pf file create --project P --goal G [--repo NAME]... [--after ID]... [--relation KIND:ID]... [flags] | --stdin\n' +
  'pf file edit <id> [flags] | --stdin\n' +
  'pf file comment <id> --body TEXT [--reply-to COMMENT]\n' +
  'pf file show <id> [--events]\n' +
  'pf file dep add <blocking> <blocked> [--kind KIND]\n' +
  'pf file dep rm <blocking> <blocked> [--kind KIND]\n' +
  'pf file dep list <id>\n' +
  'pf file analysis confirm <id> [--bundle LANE] [--approve]\n' +
  'pf file analysis answer <id> --content TEXT [--bundle LANE] [--approve]\n' +
  'pf file analysis redo <id>\n' +
  'pf file note list [<id>] [--project P] [--milestone M] [--state S | --unresolved] [--related]\n' +
  'pf file note resolve <note> --agree | --defer (--milestone M | --wi W) [--reason R] | --disagree "<one sentence>"\n' +
  followupUsage + '\n' +
  releaseUsage + '\n\n' +
  "A finished analysis is decided by the station: the ticket goes ready, or\n" +
  'waits on a person (needs_owner) with its questions in a comment.\n' +
  '`pf file analysis confirm <id>` accepts every recommendation (written into\n' +
  '`## 已定`) and makes the ticket ready; `pf file analysis answer <id>`\n' +
  'records the answers in `## 已定`, sends the ticket back to draft and runs\n' +
  'an update round. An AI-started ticket needs --approve (a maintainer\'s,\n' +
  'only when the owner has said so). A ticket filed with --suggest-lane\n' +
  "is bound to the analysis's suggested lane on confirm (--bundle names\n" +
  'another).\n\n' +
  '`pf file analysis redo <id>` re-schedules a draft, needs_owner, ready or parked\n' +
  "execution ticket's pre-submit analysis for an analysis in the old format,\n" +
  'written against a stale base, or after a materially changed scope. The\n' +
  "old analysis (旧分析) is kept verbatim in the ticket's `## 历次分析` section; the\n" +
  'new draft is decided again when it finishes. A\n' +
  'claimed, running or terminal ticket, or one with a local execution job,\n' +
  'a running analysis task or a pending analysis request, is refused.\n' +
  'Across the machines sharing one AIHub a ticket has at most one analysis\n' +
  'round: a redo or a create-time analysis registers it before anything is\n' +
  "queued or written, and a ticket another machine's round holds is refused\n" +
  'naming that machine and round. A round whose machine stops renewing it\n' +
  'lapses after 5 minutes, and its late writes are refused with the ticket\n' +
  'unchanged. Upgrade the AIHub before the machines.\n\n' +
  'Dependencies are edges inside one project, `blocks` by default: the\n' +
  'blocked work item is not claimed until every blocker is DONE. A blocker\n' +
  'must be an execution ticket (bundle bound). A failed or canceled\n' +
  'blocker sends a ready ticket to needs_owner, with a comment naming the\n' +
  'ways on (remove the edge, cancel, or answer). --kind names the\n' +
  'other kinds, which hold nothing back: fixes ("B fixes the red A\n' +
  'brought in"), follows_up ("B follows up A"), supersedes, related.\n' +
  '--after and --relation are atomic: a bad entry creates nothing.\n\n' +
  'Comments are append-only: each carries author, server time, body and an\n' +
  'optional reply_to on the SAME work item. There is no edit and no delete.\n\n' +
  'Run notes are what steps recorded while they ran — a choice, a doubt,\n' +
  'a finding — each kept on its work item. The wrap marks each one\n' +
  'handled, pending, follow_up or dropped; a pending one waits for the work\n' +
  "item's reporter, a project maintainer or an admin to agree, defer it\n" +
  '(to a milestone or a work item) or disagree, which files a follow-up\n' +
  'work item in the same step. --unresolved lists the pending ones and\n' +
  'the open ones of work items that stopped; with --milestone it also lists\n' +
  'the notes deferred to that milestone. --json carries every note with its\n' +
  'stamps, every page read.\n\n' +
  'followup reads and writes the follow-up ledger: one row per item of a\n' +
  'project (the same fingerprint is the same item), every work item that\n' +
  'reported it a source. list shows the unclaimed ones by default; add\n' +
  'reports an item for a work item you may decide on; claim ties it to a\n' +
  'work item of its project (a project writer); dismiss records why it will\n' +
  'not be done (a reporter of a source, a maintainer or an admin); a claim\n' +
  'whose work item was canceled or failed reads as unclaimed again.\n' +
  'import-memories copies the memory ledger (doc.track memories titled\n' +
  '`follow-up ledger: …`) into the table once; running it again adds nothing.\n\n' +
  'release keeps a milestone\'s version ticket. new files it (unbound, a\n' +
  'draft; the host files one by itself for a milestone an open work item\n' +
  'names, where a repository carries the release procedure); plan sets the\n' +
  'mainline branch, the cutoff — after it, a work item filed or moved into\n' +
  'the milestone goes to --next unless the create or edit says\n' +
  '--after-cutoff — and the next milestone, in the ticket\'s `## 版本计划`.\n' +
  'The host\'s release gate judges a version ticket in preparation every\n' +
  'ten minutes: the milestone\'s work items all finished, the latest batch\n' +
  'of the branch green with no known red left unwaived, no unresolved run\n' +
  'note, every `## 已定` ruling marked 【已落地 #N】, 【推迟 → …】 or 【照发】,\n' +
  'every manual acceptance check concluded; when all of it holds the\n' +
  'ticket waits on a maintainer (needs_owner). check prints that judgement\n' +
  'now and exits 1 while it fails. confirm — a project maintainer or an\n' +
  'admin — judges again, then binds the release lane and makes the ticket\n' +
  'ready in one write; nothing else binds that lane. waive lets a release\n' +
  'past the known red a fix ticket carries, for a reason, until an end\n' +
  '(a maintainer or an admin); the red stays known.';

/** The human face of a work-item answer: a blank line, then the detail record. */
function renderDetail(cli: CliContext, raw: RawJSON): void {
  finishAs(cli, raw, clic.WIView, (wi) => {
    cli.stdout.write('\n');
    renderWIDetail(cli.stdout, wi);
  });
}

/** `pf file analysis confirm|answer|redo <id>`. */
async function runAnalysis(cli: CliContext, args: string[]): Promise<void> {
  const action = args[0] ?? '';
  const f = subFlags(cli, 'file analysis ' + action);
  const approve = action === 'redo' ? null : f.bool('approve', false, "a maintainer's approval of an AI-started ticket (only when the owner has said so)");
  const content = new OptString();
  if (action === 'answer') f.var(content, 'content', "the answers; '-' reads stdin, '@file' reads a file");
  const lane = new OptString();
  if (action !== 'redo') f.var(lane, 'bundle', "bind this lane in the same write (default for confirm: the analysis's suggestion when the ticket has none)");
  const rest = args.length === 0 ? [] : parseCommandArgs(f, args.slice(1));
  if (args.length === 0 || rest.length !== 1) {
    throw new Error("file analysis: expected `confirm <id>`, `answer <id> --content …` or `redo <id>` — accept the analysis as it stands, answer its questions, or re-schedule a stale one (see `pf help file`)");
  }
  const ref = rest[0]!;
  cli.bindRef(ref);
  switch (action) {
    case 'confirm': {
      const raw = await fileAnalysisConfirm(await cli.opContext(), { ref, approve: approve?.value === true, ...(lane.isSet ? { bundle: lane.val } : {}) });
      finishAs(cli, raw, clic.WIView, (v) => {
        cli.stdout.write(`已确认分析（按建议放行；推荐已写进 \`## 已定\`）：${displayName(v.slug, v.id)}\n`);
      });
      return;
    }
    case 'answer': {
      if (!content.isSet) throw new Error('file analysis answer: --content is required (text, @file or -)');
      const answer = await readValueOrStdin(cli, content.val);
      const r = await fileAnalysisAnswer(await cli.opContext(), { ref, answer, approve: approve?.value === true, ...(lane.isSet ? { bundle: lane.val } : {}) });
      if (r.state === 'scheduled') cli.stdout.write(`已记下回答，票回到草稿；更新分析已安排：${r.taskID}\n`);
      else cli.stdout.write(`已记下回答，票回到草稿；更新分析已排队（daemon 会在有空位时派出）\n`);
      return;
    }
    case 'redo': {
      const r = await fileAnalysisRedo(await cli.opContext(), { ref });
      if (r.state === 'scheduled') cli.stdout.write(`已重新安排分析：${r.taskID}（旧分析已归档到 \`## 历次分析\`；分析结束后主机自动判定：就绪或待人回答）\n`);
      else cli.stdout.write(`分析重排已排队（${r.requestID}；daemon 会在有空位时自动派出）\n`);
      return;
    }
    default:
      throw new Error(`file analysis: unknown action ${goQuote(action)} — expected \`confirm <id>\`, \`answer <id>\` or \`redo <id>\` (see \`pf help file\`)`);
  }
}

/** `pf file dep add|rm <blocking> <blocked> [--kind K]`, `pf file dep list <id>`: "A blocks B" = `dep add A B`. */
async function runDep(cli: CliContext, args: string[]): Promise<void> {
  if (args.length === 0) throw new Error('file dep: expected add|rm|list (see `pf help file`)');
  const sub = args[0]!;
  const fs = subFlags(cli, 'file dep ' + sub);
  const kind = sub === 'list' ? null : fs.string('kind', 'blocks', 'the edge kind: blocks (the default, the only one that holds the second side back), fixes, follows_up, supersedes or related');
  const rest = parseCommandArgs(fs, args.slice(1));
  let raw: RawJSON;
  let self: string;
  switch (sub) {
    case 'add':
    case 'rm': {
      if (rest.length !== 2) throw new Error(`file dep ${sub}: expected <blocking> <blocked> ("A blocks B" is \`pf file dep ${sub} A B\`)`);
      const [blocking, blocked] = rest as [string, string];
      cli.bindRef(blocking);
      cli.bindRef(blocked);
      const ctx = await cli.opContext();
      try {
        if (!(wistatus.DependencyKinds as readonly string[]).includes(kind!.value)) throw new Error(`file dep ${sub}: --kind ${goQuote(kind!.value)} is not one of ${wistatus.DependencyKinds.join(', ')}`);
        raw = await (sub === 'add' ? fileDepAdd : fileDepRm)(ctx, { blocking, blocked, kind: kind!.value });
      } catch (err) {
        throw cli.json ? err : reasonErr(err);
      }
      self = blocked;
      break;
    }
    case 'list':
      if (rest.length !== 1) throw new Error('file dep list: expected exactly one work item id');
      self = rest[0]!;
      cli.bindRef(self);
      raw = await fileDepList(await cli.opContext(), { ref: self });
      break;
    default:
      throw new Error(`file dep: unknown action ${goQuote(sub)} (expected add|rm|list)`);
  }
  finishAs(cli, raw, DepsView, (d) => {
    cli.stdout.write(`${self}\n`);
    renderDeps(cli.stdout, d);
  });
}

/** `pf file edit <id> [flags] | --stdin`: a PATCH carrying only the flags given. */
async function runEdit(cli: CliContext, args: string[]): Promise<void> {
  const f = subFlags(cli, 'file edit');
  const goal = new OptString();
  const content = new OptString();
  const labels = new StringList();
  const priority = new OptString();
  const milestone = new OptString();
  const waitingOn = new OptString();
  const bundle = new OptString();
  const parent = new OptString();
  const assignee = new OptString();
  const useStdin = f.bool('stdin', false, 'read the full PATCH-body JSON from stdin');
  const afterCutoff = f.bool('after-cutoff', false, "move it into --milestone even past the milestone version's cutoff (else it goes to the next version)");
  f.var(bundle, 'bundle', 'bundle_name (empty string unbinds); aihub accepts it only while the work item is queued and never claimed');
  f.var(goal, 'goal', 'new goal');
  f.var(content, 'content', "new markdown background; '-' reads stdin, '@file' reads a file");
  f.var(labels, 'label', 'labels (repeatable; replaces the whole set)');
  f.var(priority, 'priority', 'low|normal|high|urgent');
  f.var(milestone, 'milestone', 'milestone (empty string clears it)');
  f.var(waitingOn, 'waiting-on', 'waiting_on value');
  f.var(assignee, 'assignee', 'the executor, a user id: only their primary host claims it ("" = back to the reporter); in preparation only');
  f.var(parent, 'parent', 'only "" — detaches the work item from its parent (aihub refuses a running one; re-parenting is not supported)');
  // no --attr: attrs are set at create only (AIHub's PATCH whitelist refuses the key, CORE-400 IMMUTABLE)
  const rest = parseCommandArgs(f, args);
  if (rest.length !== 1 && !useStdin.value) throw new Error('file edit: expected exactly one work item id');
  let id = rest.length === 1 ? rest[0]! : '';

  let body: Record<string, unknown> = {};
  if (useStdin.value) {
    let decoded: Record<string, unknown> | null;
    try {
      decoded = decode(go.map(go.any), readStdin(cli).toString('utf8')) as Record<string, unknown> | null;
    } catch (e) {
      throw new WrappedError('stdin JSON: ', e);
    }
    body = decoded ?? {};
    const sid = Object.hasOwn(body, 'id') ? body.id : undefined;
    if (typeof sid === 'string' && id === '') id = sid;
    delete body.id;
  }
  if (id === '') throw new Error('file edit: work item id required');
  cli.bindRef(id);
  // polyforge#77: AIHub only clears parent_id (re-parenting is IMMUTABLE); a value is refused before the wire
  if (parent.isSet && parent.val !== '') throw new Error(`file edit: --parent only detaches (--parent ""); re-parenting ${id} under ${parent.val} is not supported`);
  if (goal.isSet) body.goal = goal.val;
  if (content.isSet) body.content = readValueOrStdin(cli, content.val);
  if (labels.items.length > 0) body.labels = [...labels.items];
  if (priority.isSet) body.priority = priority.val;
  if (milestone.isSet) body.milestone = milestone.val;
  if (waitingOn.isSet) body.waiting_on = waitingOn.val;
  if (bundle.isSet) body.bundle_name = bundle.val === '' ? null : bundle.val;
  if (parent.isSet) body.parent_id = null;
  if (assignee.isSet) body.assignee = assignee.val === '' ? null : assignee.val;
  const ctx = await cli.opContext();
  if (typeof body.milestone === 'string' && body.milestone !== '' && !afterCutoff.value) {
    const wi = await ctx.hub.getWorkItem(id);
    if (wi.milestone !== body.milestone) {
      const d = await cutoffMilestone(ctx, wi.project, body.milestone, wi.attrs, false);
      if (d.redirected) {
        cli.stderr.write(`milestone ${body.milestone} closed for new work at ${d.cutoff_at}: moved ${d.milestone ? `into ${d.milestone}` : 'out of every milestone'} (--after-cutoff keeps ${body.milestone})\n`);
        body.milestone = d.milestone;
      }
    }
  }
  let raw: RawJSON;
  try {
    raw = await fileEdit(ctx, { ref: id, body, afterCutoff: true });
  } catch (err) {
    // --json keeps the server envelope verbatim
    throw cli.json ? err : reasonErr(err);
  }
  renderDetail(cli, raw);
  // a lane bound to a draft starts its preparation, as a create on it does
  const bound = typeof body.bundle_name === 'string' ? body.bundle_name : '';
  const edited = bound !== '' || body.goal !== undefined || body.content !== undefined ? decodeLoose(api.WorkItem, raw) : null;
  if ((body.goal !== undefined || body.content !== undefined) && (edited?.status === wistatus.StatusRunning || edited?.status === wistatus.StatusPaused)) {
    cli.stderr.write(`file edit: ${displayName(edited.slug ?? '', edited.id ?? id)} is ${edited.status}: a changed goal or acceptance sends it back to draft at its next step boundary (its branch stays, its analysis is redone)\n`);
  }
  if (bound !== '' && edited?.status === wistatus.StatusDraft) {
    await scheduleAnalysisNotice(cli, ctx, { project: edited.project ?? '', goal: edited.goal ?? '', bundle_name: bound }, edited.id ?? '', edited.status, 'file edit');
  }
}

/** `pf file comment <id> --body TEXT [--reply-to COMMENT]`: the only comment write. */
async function runComment(cli: CliContext, args: string[]): Promise<void> {
  const f = subFlags(cli, 'file comment');
  const body = new OptString();
  const replyTo = new OptString();
  f.var(body, 'body', "comment text ('-' reads stdin, '@file' reads a file)");
  f.var(replyTo, 'reply-to', 'id of an earlier comment on the SAME work item');
  const rest = parseCommandArgs(f, args);
  if (rest.length !== 1) throw new Error('file comment: expected exactly one work item id');
  const ref = rest[0]!;
  cli.bindRef(ref);
  if (!body.isSet) throw new Error('file comment: --body is required');
  const req: api.AddCommentRequest = { body: readValueOrStdin(cli, body.val) };
  if (replyTo.isSet) req.reply_to = replyTo.val;
  const raw = await fileComment(await cli.opContext(), { ref, req });
  finishAs(cli, raw, api.Comment, (c) => {
    cli.stdout.write('\n');
    renderComment(cli.stdout, c);
  });
}

/**
 * `pf file show <id> [--events]`: the detail record; the human face appends the dependency block (and the event list),
 * --json stays the verbatim body. A step agent cannot run it: `pf file` is a data verb the step token is refused.
 */
async function runShow(cli: CliContext, args: string[]): Promise<void> {
  const f = subFlags(cli, 'file show');
  const events = f.bool('events', false, "also read AIHub's event history of the work item (attrs.events)");
  const rest = parseCommandArgs(f, args);
  if (rest.length !== 1) throw new Error('file show: expected exactly one work item id');
  const ref = rest[0]!;
  cli.bindRef(ref);
  const r = await fileShow(await cli.opContext(), { ref, deps: !cli.json, events: events.value });
  let deps: DepsView | null = null;
  if (r.deps !== null) {
    try {
      deps = decode(DepsView, r.deps.toString('utf8')) ?? {};
    } catch (e) {
      throw new WrappedError('file show: dependencies: ', e);
    }
  }
  finishAs(cli, r.wi, clic.WIView, (wi) => {
    cli.stdout.write('\n');
    renderWIDetail(cli.stdout, wi);
    renderDeps(cli.stdout, deps);
    if (events.value) renderEvents(cli.stdout, wi.attrs?.['events']);
  });
}

/** The `pf file` verb: create, edit, comment, show, dep, analysis (the verb's own set has no flags: the tail goes to the action). */
export const fileVerb: Verb = {
  usage: fileUsage,
  setup() {},
  async run(cli, _fs, args) {
    if (args.length === 0) throw new Error('file: expected create|edit|comment|show|dep (see `pf help file`)');
    const [sub, ...rest] = args as [string, ...string[]];
    switch (sub) {
      case 'create':
        return runCreate(cli, rest);
      case 'edit':
        return runEdit(cli, rest);
      case 'comment':
        return runComment(cli, rest);
      case 'show':
        return runShow(cli, rest);
      case 'dep':
        return runDep(cli, rest);
      case 'analysis':
        return runAnalysis(cli, rest);
      case 'followup':
        return runFollowup(cli, rest);
      case 'note':
        return runNote(cli, rest);
      case 'release':
        return runRelease(cli, rest);
      default:
        throw new Error(`file: unknown action ${goQuote(sub)}`);
    }
  },
};
