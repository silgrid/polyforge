import { socket as routes } from '@polyforge/contract';
import { api, cli as clic, decode, wistatus, type TicketReviewReply, type TicketReviewRequest } from '@polyforge/contract/host';
import { WrappedError } from '@polyforge/kernel';
import type { Verb } from '../../kernel/command.ts';
import type { CliContext } from '../../kernel/context.ts';
import { OptString, parseCommandArgs, StringList, subFlags } from '../../kernel/flag.ts';
import { diagnosticString } from '@polyforge/kernel';
import { isButler, type RawJSON } from '@polyforge/execution';
import { finishRead, out } from '../../render/index.ts';
import {
  fileAnalysisConfirm, fileAutoRecord, fileComment, fileDepAdd, fileDepList,
  fileDepRm, fileEdit, fileJira, fileShow, reasonErr,
} from '@polyforge/workitem';
import { runCreate, readyExempt } from './create.ts';
import { runNote } from './note.ts';
import { releaseUsage, runRelease } from './release.ts';
import { followupUsage, runFollowup } from './followup.ts';
import { renderComment, renderThreadComment } from '../../shared/thread.ts';
import { readStdin, readValueOrStdin } from '../../shared/input.ts';
import { displayName } from '../../shared/wi.ts';
import { type DepsView, readDeps, renderDeps, renderEvents, renderWIDetail } from './render.ts';
import { decodeLoose } from '../../shared/response.ts';

export const fileUsage =
  'pf file create --project P --goal G [--repo NAME]... [--after ID]... [--relation KIND:ID]... [flags] | --stdin\n' +
  'pf file edit <id> [flags] | --stdin\n' +
  'pf file comment <id> --body TEXT [--reply-to COMMENT]\n' +
  'pf file show <id> [--events]\n' +
  'pf file jira <id>\n' +
  'pf file dep add <blocking> <blocked> [--kind KIND]\n' +
  'pf file dep rm <blocking> <blocked> [--kind KIND]\n' +
  'pf file dep list <id>\n' +
  'pf file review <id> --content TEXT | --skip WORDS\n' +
  'pf file analysis confirm <id> [--approve]\n' +
  'pf file note list [<id>] [--project P] [--milestone M] [--state S]\n' +
  followupUsage + '\n' +
  releaseUsage + '\n\n' +
  'Other flags of create and edit:\n' +
  '  --goal TEXT         edit: the new goal\n' +
  '  --content TEXT      markdown background; - reads stdin, @file reads a file\n' +
  '  --label LABEL       label (repeatable; edit replaces the whole set)\n' +
  '  --priority P        low|normal|high|urgent\n' +
  '  --milestone NAME    milestone name (edit: "" clears it)\n' +
  '  --bundle NAME       non-empty makes an execution ticket; session = the main\n' +
  '                      session works it by hand, no workflow runs it (edit: ""\n' +
  '                      unbinds; only while the ticket is queued, never claimed)\n' +
  '  --parent ID         parent work item id (edit: only "", which detaches it)\n' +
  '  --attr PATH=JSON    create: business attr (repeatable; a dotted path nests:\n' +
  '                      split.origin=X stores {"split":{"origin":"X"}})\n' +
  '  --waiting-on VALUE  edit: waiting_on value\n' +
  '  --assignee USER     edit, in preparation only: the executor, a user id; only\n' +
  '                      their primary host claims it ("" = back to the reporter)\n\n' +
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
  'blocker sends a ready ticket to needs_owner, with an auto record naming\n' +
  'the ways on (remove the edge, cancel, or change the plan). --kind names the\n' +
  'other kinds, which hold nothing back: fixes ("B fixes the red A\n' +
  'brought in"), follows_up ("B follows up A"), supersedes, related.\n' +
  '--after and --relation are atomic: a bad entry creates nothing.\n\n' +
  'Comments are what people write; one written here is marked AI-drafted and\n' +
  'tells the ticket\'s executor and the author it replies to. show lists them\n' +
  'apart from the auto records the workflow writes, which take no reply. A\n' +
  'ticket butler\'s comment is an auto record. There is no edit and no delete.\n\n' +
  'jira prints, as JSON, what the ticket\'s Jira issue holds now, its last 50\n' +
  'comments included. It reads with your own Jira login and writes nothing.\n\n' +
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
  'draft); plan sets the mainline branch, the cutoff — after it, a work\n' +
  'item filed or moved into the milestone goes to --next unless the create\n' +
  'or edit says --after-cutoff — and the next milestone, in the ticket\'s\n' +
  '`## 版本计划`. check judges the gate now and exits 1 while it fails: the\n' +
  'milestone\'s work items all finished, the latest batch of the branch\n' +
  'green with no known red left unwaived, no other ticket waiting for a\n' +
  'person, every `## 已定` ruling marked 【已落地 #N】, 【推迟 → …】 or 【照发】,\n' +
  'every manual acceptance check recorded in a run note. confirm — a\n' +
  'project maintainer or an admin, on a needs_owner ticket — judges again,\n' +
  'then binds the release lane and makes the ticket ready in one write;\n' +
  'nothing else binds that lane. No host files one, judges it or moves it\n' +
  'to needs_owner by itself. waive lets a release\n' +
  'past the known red a fix ticket carries, for a reason, until an end\n' +
  '(a maintainer or an admin); the red stays known.';

function renderDetail(cli: CliContext, raw: RawJSON): void {
  finishRead(cli, raw, source => decode(clic.WIView, source), (wi) => {
    cli.stdout.write('\n');
    renderWIDetail(cli.stdout, wi);
  });
}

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
  const rest = parseCommandArgs(f, args);
  if (rest.length !== 1 && !useStdin.value) throw new Error('file edit: expected exactly one work item id');
  let id = rest.length === 1 ? rest[0]! : '';

  let body: Record<string, unknown> = {};
  if (useStdin.value) {
    let decoded: Record<string, unknown> | null;
    try {
      decoded = JSON.parse(readStdin(cli).toString('utf8'));
      if (Array.isArray(decoded) || typeof decoded !== 'object') {
        throw new Error(`expected an object, got ${Array.isArray(decoded) ? 'an array' : `a ${typeof decoded}`}`);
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
  let raw: RawJSON;
  try {
    raw = await fileEdit(ctx, {
      ref: id, body, afterCutoff: afterCutoff.value,
      onRedirect: (to) => cli.stderr.write(`milestone ${body.milestone} closed for new work at ${to.cutoff_at}: moved ${to.milestone ? `into ${to.milestone}` : 'out of every milestone'} (--after-cutoff keeps ${body.milestone})\n`),
    });
  } catch (err) {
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
  const req = { body: readValueOrStdin(cli, body.val), ...(replyTo.isSet && { reply_to: replyTo.val }) };
  const ctx = await cli.opContext();
  if (isButler(cli.env)) {
    finishRead(cli, await fileAutoRecord(ctx, { ref, req }), source => decode(api.Comment, source), (c) => {
      cli.stdout.write('\n');
      renderComment(cli.stdout, c, c.author);
    });
    return;
  }
  finishRead(cli, await fileComment(ctx, { ref, req: { ...req, ai_drafted: true } }), source => decode(api.ThreadComment, source), (c) => {
    cli.stdout.write('\n');
    renderThreadComment(cli.stdout, c);
  });
}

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

async function runJira(cli: CliContext, args: string[]): Promise<void> {
  const rest = parseCommandArgs(subFlags(cli, 'file jira'), args);
  if (rest.length !== 1) throw new Error('file jira: expected exactly one work item id');
  const ref = rest[0]!;
  cli.bindRef(ref);
  out(cli, await fileJira(await cli.opContext(), { ref }));
}

const actions = 'create|edit|comment|show|jira|dep|review|analysis|followup|note|release';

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
      case 'jira':
        return runJira(cli, rest);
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
