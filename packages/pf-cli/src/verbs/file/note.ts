// note.ts — `pf file note`: the run notes steps recorded, as people read and conclude them.
//
//	pf file note list [<id>] [--project P] [--milestone M] [--state S | --unresolved] [--related]
//	pf file note resolve <note> --agree [--reason R]
//	pf file note resolve <note> --defer (--milestone M | --wi W) [--reason R]
//	pf file note resolve <note> --disagree "<one sentence>"
//
// The list reads every page AIHub answers (next_cursor) into one document, so `--json` carries every note with
// its stamps. A conclusion is the work item's reporter's, a project maintainer's or an admin's; AIHub records which
// of the three it was made as. A disagreement files the follow-up work item — draft, in the note's project, a
// follows_up of the note's work item — and concludes the note in that create's one transaction.

import { api, decode, ERROR_CODES, go, marshal, type GoType } from '@polyforge/pf-core/contract';
import { asPfError } from '@polyforge/pf-core/errors';
import { WrappedError } from '@polyforge/pf-core/errors';
import { goQuote } from '@polyforge/pf-core/gostd';
import type { CliContext } from '../../kernel/context.ts';
import { OptString, parseCommandArgs, subFlags } from '../../kernel/flag.ts';
import type { Op, RawJSON } from '../../kernel/op.ts';
import { finishAs, printJSON } from '../../render/index.ts';
import { reasonErr } from './ops.ts';

/** fileNoteList's input: one work item's notes (ref), or the notes the filter selects across work items. */
export interface FileNoteListInput {
  ref?: string;
  project?: string;
  milestone?: string;
  state?: string;
  related?: boolean;
}

const Page: GoType<api.RunNotesList> = api.RunNotesList;

function pageOf(b: Buffer | null, what: string): api.RunNotesList {
  try {
    return decode(Page, (b ?? Buffer.alloc(0)).toString('utf8')) ?? { notes: [], tickets: [] };
  } catch (e) {
    throw new WrappedError(what + ': ', e);
  }
}

/** The notes as one document: every page followed, the tickets each once. */
export const fileNoteList: Op<FileNoteListInput, api.RunNotesList> = async (ctx, f) => {
  if (f.ref) return pageOf(await ctx.hub.workItemNotesRaw(f.ref), 'file note list');
  const out: api.RunNotesList = { notes: [], tickets: [] };
  const seen = new Set<string>();
  let after = '';
  for (;;) {
    const p = pageOf(await ctx.hub.listNotesRaw({ project: f.project, milestone: f.milestone, state: f.state, related: f.related, after }), 'file note list');
    out.notes!.push(...(p.notes ?? []));
    for (const t of p.tickets ?? []) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      out.tickets!.push(t);
    }
    if (!p.next_cursor) return out;
    after = p.next_cursor;
  }
};

/** fileNoteResolve's input. */
export interface FileNoteResolveInput {
  note: string;
  req: api.RunNoteResolve;
}

export const fileNoteResolve: Op<FileNoteResolveInput, RawJSON> = async (ctx, { note, req }) => (await ctx.hub.resolveNoteRaw(note, req)) ?? Buffer.alloc(0);

/** fileNoteDisagree's answer: the note as concluded, and its follow-up work item's id. */
export interface FileNoteDisagreeResult {
  note: api.RunNote;
  followup: string;
}

/** The follow-up's goal and body: the note's work item and title, the person's reason, the note quoted. */
export function followupOf(n: api.RunNote, reason: string): { goal: string; content: string } {
  const quote = (t: string) => t.split('\n').map((line) => '> ' + line).join('\n');
  let content = `运行记录 ${n.id}（${n.kind}，${n.slug} 的步骤 ${n.step}）：${n.title}\n\n不同意的理由：${reason}\n`;
  if (n.body) content += `\n原条目的理由：\n\n${quote(n.body)}\n`;
  if (n.evidence) content += `\n原条目的证据：\n\n${quote(n.evidence)}\n`;
  return { goal: `${n.slug} 不同意：${n.title}`, content };
}

/**
 * A disagreement: the follow-up is filed with the follows_up relation and resolves_note in one create, so the note
 * and its follow-up exist together or not at all. A retry after a lost answer meets the note already disagreed with
 * (CORE-409 NOTE_RESOLVED, naming its follow-up) and answers that follow-up instead of filing a second one.
 */
export const fileNoteDisagree: Op<{ note: string; reason: string }, FileNoteDisagreeResult> = async (ctx, { note, reason }) => {
  const why = reason.trim();
  if (why === '') throw new Error('file note resolve --disagree: say why in one sentence');
  const n = await ctx.hub.note(note);
  const { goal, content } = followupOf(n, why);
  const project = n.slug.slice(0, n.slug.lastIndexOf('#'));
  let followup = '';
  try {
    const raw = await ctx.hub.createWorkItem({
      project, goal, content, relations: [{ kind: 'follows_up', from: n.work_item_id }], resolves_note: { id: n.id, reason: why },
    });
    followup = (decode(CreatedID, (raw ?? Buffer.alloc(0)).toString('utf8')) ?? {}).id ?? '';
  } catch (err) {
    const pe = asPfError(err);
    const extra = pe?.extra ? (JSON.parse(pe.extra.text) as Record<string, string>) : {};
    if (pe?.code !== ERROR_CODES.ErrCoreConflict || extra.reason !== 'NOTE_RESOLVED' || !extra.followup_wi) throw err;
    followup = extra.followup_wi;
  }
  return { note: await ctx.hub.note(note), followup };
};

/** The created work item's id, all the disagreement reads of the create's answer. */
const CreatedID: GoType<{ id?: string }> = go.struct('cli.createdID', () => [go.field('id', go.string)]);

/** The human list: each work item, then its notes (id, kind, state, title). */
function renderList(cli: CliContext, l: api.RunNotesList): void {
  const notes = l.notes ?? [];
  if (notes.length === 0) {
    cli.stdout.write('no notes\n');
    return;
  }
  for (const t of l.tickets ?? []) {
    cli.stdout.write(`${t.slug} [${t.status}] ${t.goal}\n`);
    for (const n of notes) if (n.work_item_id === t.id) cli.stdout.write(`  ${n.id}  ${n.kind}  ${n.state}  ${n.title}\n`);
  }
}

async function runList(cli: CliContext, args: string[]): Promise<void> {
  const f = subFlags(cli, 'file note list');
  const project = f.string('project', '', 'only this project');
  const milestone = f.string('milestone', '', "only this milestone's work items (with --unresolved: and the notes deferred to it)");
  const state = f.string('state', '', 'only this state: open, handled, pending, follow_up, dropped, agreed, disagreed, deferred');
  const unresolved = f.bool('unresolved', false, 'the notes waiting for a person: pending, or open on a work item that stopped');
  const related = f.bool('related', false, 'only the notes you may conclude (your own work items, or a project you maintain)');
  const rest = parseCommandArgs(f, args);
  if (rest.length > 1) throw new Error('file note list: expected at most one work item id');
  if (unresolved.value && state.value !== '') throw new Error('file note list: --unresolved and --state are one or the other');
  const ref = rest[0] ?? '';
  if (ref !== '' && (project.value || milestone.value || state.value || unresolved.value || related.value)) {
    throw new Error("file note list: a work item's notes take no filter");
  }
  if (ref !== '') cli.bindRef(ref);
  cli.bindProject(project.value);
  const l = await fileNoteList(await cli.opContext(), {
    ref, project: project.value, milestone: milestone.value, state: unresolved.value ? 'unresolved' : state.value, related: related.value,
  });
  if (cli.json) {
    printJSON(cli.stdout, marshal(api.RunNotesList, l));
    return;
  }
  renderList(cli, l);
}

async function runResolve(cli: CliContext, args: string[]): Promise<void> {
  const f = subFlags(cli, 'file note resolve');
  const agree = f.bool('agree', false, 'agree with the note');
  const defer = f.bool('defer', false, 'defer the note to a milestone (--milestone) or a work item (--wi)');
  const disagree = new OptString();
  f.var(disagree, 'disagree', 'disagree, saying why in one sentence: a follow-up work item is filed');
  const milestone = new OptString();
  const wi = new OptString();
  f.var(milestone, 'milestone', 'with --defer: the milestone that handles it');
  f.var(wi, 'wi', 'with --defer: the work item that handles it');
  const reason = f.string('reason', '', 'one line: why');
  const rest = parseCommandArgs(f, args);
  if (rest.length !== 1) throw new Error('file note resolve: expected exactly one note id (`pf file note list` shows them)');
  if ([agree.value, defer.value, disagree.isSet].filter(Boolean).length !== 1) {
    throw new Error('file note resolve: give exactly one of --agree, --defer and --disagree');
  }
  if (disagree.isSet) {
    if (milestone.isSet || wi.isSet || reason.value) throw new Error('file note resolve --disagree: its sentence is the reason; it takes no other flag');
    let r: FileNoteDisagreeResult;
    try {
      r = await fileNoteDisagree(await cli.opContext(), { note: rest[0]!, reason: disagree.val });
    } catch (err) {
      throw cli.json ? err : reasonErr(err);
    }
    if (cli.json) {
      printJSON(cli.stdout, JSON.stringify({ note: JSON.parse(marshal(api.RunNote, r.note)), followup: r.followup }));
      return;
    }
    cli.stdout.write(`${r.note.id} ${r.note.state} (as ${r.note.resolved_basis ?? ''}): follow-up ${r.followup}\n`);
    return;
  }
  const req: api.RunNoteResolve = { decision: agree.value ? 'agree' : 'defer', reason: reason.value };
  if (defer.value) {
    if (milestone.isSet === wi.isSet) throw new Error('file note resolve --defer: name exactly one of --milestone and --wi');
    if (milestone.isSet) req.defer_milestone = milestone.val;
    else req.defer_wi = wi.val;
  } else if (milestone.isSet || wi.isSet) {
    throw new Error('file note resolve --agree: takes no --milestone or --wi');
  }
  let raw: RawJSON;
  try {
    raw = await fileNoteResolve(await cli.opContext(), { note: rest[0]!, req });
  } catch (err) {
    throw cli.json ? err : reasonErr(err);
  }
  finishAs(cli, raw, api.RunNote, (n) => {
    const to = n.defer_milestone ? ' to ' + n.defer_milestone : n.defer_wi ? ' to ' + n.defer_wi : '';
    cli.stdout.write(`${n.id} ${n.state}${to} (as ${n.resolved_basis ?? ''})\n`);
  });
}

/** `pf file note list|resolve`. */
export async function runNote(cli: CliContext, args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  switch (sub) {
    case 'list':
      return runList(cli, rest);
    case 'resolve':
      return runResolve(cli, rest);
  }
  throw new Error(`file note: expected list or resolve, not ${goQuote(sub ?? '')} (see \`pf help file\`)`);
}
