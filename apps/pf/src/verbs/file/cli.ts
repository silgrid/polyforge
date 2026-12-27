// cli.ts — the `pf file` verb (Go:
// internal/polyforge/cli/verbs_aihub.go cmdFile, fileAnalysis*, fileDep,
// fileEdit, fileComment, fileShow). argv → local checks → op (ops.ts) →
// render (render.ts); create lives in create.ts. Each sub-action binds the
// project its reference names before the first Cell-scoped request and asks
// for the OpContext where Go first asks for a client.

import { socket as routes } from '@polyforge/contract';
import { api, cli as clic, decode, parseOrdered, wistatus, type TicketReviewReply, type TicketReviewRequest } from '@polyforge/contract/host';
import { WrappedError } from '@polyforge/kernel';
import type { Verb } from '../../kernel/command.ts';
import type { CliContext } from '../../kernel/context.ts';
import { OptString, parseCommandArgs, StringList, subFlags } from '../../kernel/flag.ts';
import { diagnosticString } from '@polyforge/kernel';
import type { RawJSON } from '@polyforge/execution';
import { finishRead } from '../../render/index.ts';
import {
  cutoffMilestone, fileAnalysisConfirm, fileComment, fileDepAdd, fileDepList,
  fileDepRm, fileEdit, fileShow, reasonErr,
} from '@polyforge/workitem';
import { runCreate, readyExempt } from './create.ts';
import { runNote } from './note.ts';
import { releaseUsage, runRelease } from './release.ts';
import { followupUsage, runFollowup } from './followup.ts';
import { readStdin, readValueOrStdin } from '../../shared/input.ts';
import { displayName } from '../../shared/wi.ts';
import { type DepsView, readDeps, renderComment, renderDeps, renderEvents, renderWIDetail } from './render.ts';
import { decodeLoose } from '../../shared/response.ts';

/** `pf help file` (Go cmdFile.Usage, byte for byte). */
export const fileUsage =
  'pf file create --project P --goal G [--repo NAME]... [--after ID]... [--relation KIND:ID]... [flags] | --stdin\n' +
  'pf file edit <id> [flags] | --stdin\n' +
  'pf file comment <id> --body TEXT [--reply-to COMMENT]\n' +
  'pf file show <id> [--events]\n' +
  'pf file dep add <blocking> <blocked> [--kind KIND]\n' +
  'pf file dep rm <blocking> <blocked> [--kind KIND]\n' +
  'pf file dep list <id>\n' +
  'pf file review <id> --content TEXT | --skip WORDS\n' +
  'pf file analysis confirm <id> [--approve]\n' +
  'pf file note list [<id>] [--project P] [--milestone M] [--state S]\n' +
  followupUsage + '\n' +
  releaseUsage + '\n\n' +
  'review hands in the plan review of a draft, needs_owner or unclaimed\n' +
  'ready ticket: --content the conclusion, with one line 结论：通过,\n' +
  '结论：改后通过 or 结论：退回; --skip the owner\'s words for no review. The\n' +
  'host checks the ticket first and names everything missing; nothing is\n' +
  'written then. 通过 and --skip put the ticket before its owner\n' +
  '(needs_owner) and bind the project\'s default workflow when it names\n' +
  'none; the other two send it back to draft.\n\n' +
  '`pf submit <id>` confirms a ticket waiting on its owner and runs it;\n' +
  '`pf file analysis confirm <id>` only makes it ready, to run later. Both\n' +
  'write the edges its `## 分析` names (依赖：after #N). An AI-started ticket\n' +
  'needs --approve (a maintainer\'s, only when the owner has said so).\n\n' +
  'Dependencies are edges inside one project, `blocks` by default: the\n' +
  'blocked work item is not claimed until every blocker is DONE. A blocker\n' +
  'must be an execution ticket (bundle bound). A failed or canceled\n' +
  'blocker sends a ready ticket to needs_owner, with a comment naming the\n' +
  'ways on (remove the edge, cancel, or change the plan). --kind names the\n' +
  'other kinds, which hold nothing back: fixes ("B fixes the red A\n' +
  'brought in"), follows_up ("B follows up A"), supersedes, related.\n' +
  '--after and --relation are atomic: a bad entry creates nothing.\n\n' +
  'Comments are append-only: each carries author, server time, body and an\n' +
  'optional reply_to on the SAME work item. There is no edit and no delete.\n\n' +
  'Run notes are what steps recorded while they ran — a choice, a doubt,\n' +
  'a finding — each kept on its work item. The wrap marks each one\n' +
  'handled, follow_up or dropped; nobody concludes a note afterwards.\n' +
  '--json carries every note with its stamps, every page read.\n\n' +
  'followup reads and writes the follow-up ledger: one row per item of a\n' +
  'project (the same fingerprint is the same item), every work item that\n' +
  'reported it a source. list shows the unclaimed ones by default; add\n' +
  'reports an item for a work item you may decide on; claim ties it to a\n' +
  'work item of its project (a project writer); dismiss records why it will\n' +
  'not be done (a reporter of a source, a maintainer or an admin); a claim\n' +
  'whose work item was canceled or failed reads as unclaimed again.\n\n' +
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
  finishRead(cli, raw, source => decode(clic.WIView, source), (wi) => {
    cli.stdout.write('\n');
    renderWIDetail(cli.stdout, wi);
  });
}

/** `pf file review <id> --content C | --skip WORDS`: the plan review handed to the host, which checks and writes it. */
async function runReview(cli: CliContext, args: string[]): Promise<void> {
  const f = subFlags(cli, 'file review');
  const content = new OptString();
  const skip = new OptString();
  f.var(content, 'content', "the review's conclusion, with one line 结论：通过｜改后通过｜退回; '-' reads stdin, '@file' reads a file");
  f.var(skip, 'skip', "the owner's words for running it without a review (only when the owner has said so)");
  const rest = parseCommandArgs(f, args);
  if (rest.length !== 1) throw new Error('file review: expected exactly one work item id');
  if (content.isSet === skip.isSet) throw new Error("file review: give one of --content (the review's conclusion) and --skip (the owner's words for no review)");
  const ref = rest[0]!;
  cli.bindRef(ref);
  const said = content.isSet ? { content: readValueOrStdin(cli, content.val) } : { skip: skip.val };
  const ctx = await cli.opContext();
  const body: TicketReviewRequest = { work_item_id: ref, ...said, ...(skip.isSet ? { by: ctx.identity.user } : {}) };
  const raw = await ctx.station(routes.postTicketReview, { body });
  finishRead(cli, raw, source => JSON.parse(source) as TicketReviewReply, ({ slug, status, verdict, bound_bundle }) => {
    if (bound_bundle) cli.stdout.write(`${slug} 已绑定项目的默认工作流 ${bound_bundle}\n`);
    cli.stdout.write(status === wistatus.StatusNeedsOwner
      ? `${slug} ${verdict === 'waived' ? '免审查' : '审查通过'}，等你确认；用户说可以跑之后：pf submit ${slug}\n`
      : `${slug} 审查没过（${verdict === 'revise' ? '改后通过' : '退回'}），是草稿；改完再运行 pf file review ${slug}\n`);
  });
}

/** `pf file analysis confirm <id>`. */
async function runAnalysis(cli: CliContext, args: string[]): Promise<void> {
  const f = subFlags(cli, 'file analysis confirm');
  const approve = f.bool('approve', false, "a maintainer's approval of an AI-started ticket (only when the owner has said so)");
  const rest = args[0] === 'confirm' ? parseCommandArgs(f, args.slice(1)) : [];
  if (rest.length !== 1) throw new Error("file analysis: expected `confirm <id>` — make the ticket ready without submitting it (see `pf help file`)");
  const ref = rest[0]!;
  cli.bindRef(ref);
  const raw = await fileAnalysisConfirm(await cli.opContext(), { ref, approve: approve.value === true });
  finishRead(cli, raw, source => decode(clic.WIView, source), (v) => {
    cli.stdout.write(`已确认，转为就绪，没有提交：${displayName(v.slug, v.id)}\n`);
  });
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
        if (!(wistatus.DependencyKinds as readonly string[]).includes(kind!.value)) throw new Error(`file dep ${sub}: --kind ${diagnosticString(kind!.value)} is not one of ${wistatus.DependencyKinds.join(', ')}`);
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
      throw new Error(`file dep: unknown action ${diagnosticString(sub)} (expected add|rm|list)`);
  }
  finishRead(cli, raw, readDeps, (d) => {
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
  f.var(bundle, 'bundle', 'bundle_name (empty string unbinds; session = the main session works it by hand, no workflow runs it); aihub accepts it only while the work item is queued and never claimed');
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
      const source = readStdin(cli).toString('utf8');
      parseOrdered(source);
      decoded = JSON.parse(source);
      if (Array.isArray(decoded) || typeof decoded !== 'object') {
        const kind = Array.isArray(decoded) ? 'array' : typeof decoded;
        throw new Error(`json: cannot unmarshal ${kind} into Go value of kind map`);
      }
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
  // AIHub only clears parent_id (re-parenting is IMMUTABLE); a value is refused before the wire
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
  const bound = typeof body.bundle_name === 'string' ? body.bundle_name : '';
  const edited = bound !== '' || body.goal !== undefined || body.content !== undefined ? decodeLoose(source => decode(api.WorkItem, source), raw) : null;
  if ((body.goal !== undefined || body.content !== undefined) && (edited?.status === wistatus.StatusRunning || edited?.status === wistatus.StatusPaused)) {
    cli.stderr.write(`file edit: ${displayName(edited.slug ?? '', edited.id ?? id)} is ${edited.status}: a changed goal or acceptance sends it back to draft at its next step boundary (its branch stays; its plan is reviewed again before it runs)\n`);
  }
  if (bound !== '' && edited?.status === wistatus.StatusDraft) {
    await readyExempt(cli, ctx, { id: edited.id ?? '', status: edited.status, project: edited.project ?? '', bundle: bound }, 'file edit');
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
  finishRead(cli, raw, source => decode(api.Comment, source), (c) => {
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
      deps = readDeps(r.deps.toString('utf8'));
    } catch (e) {
      throw new WrappedError('file show: dependencies: ', e);
    }
  }
  finishRead(cli, r.wi, source => decode(clic.WIView, source), (wi) => {
    cli.stdout.write('\n');
    renderWIDetail(cli.stdout, wi);
    renderDeps(cli.stdout, deps);
    if (events.value) renderEvents(cli.stdout, wi.attrs?.['events']);
  });
}

const actions = 'create|edit|comment|show|dep|review|analysis|followup|note|release';

/** The `pf file` verb: create, edit, comment, show, dep, review, analysis (the verb's own set has no flags: the tail goes to the action). */
export const fileVerb: Verb = {
  usage: fileUsage,
  setup() {},
  async run(cli, _fs, args) {
    if (args.length === 0) throw new Error(`file: expected ${actions} (see \`pf help file\`)`);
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
      case 'review':
        return runReview(cli, rest);
      case 'analysis':
        return runAnalysis(cli, rest);
      case 'followup':
        return runFollowup(cli, rest);
      case 'note':
        return runNote(cli, rest);
      case 'release':
        return runRelease(cli, rest);
      default:
        throw new Error(`file: unknown action ${diagnosticString(sub)} (expected ${actions})`);
    }
  },
};
