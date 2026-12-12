// note.ts — `pf file note`: the run notes steps recorded, as people read them.
//
//	pf file note list [<id>] [--project P] [--milestone M] [--state S]
//
// The list reads every page AIHub answers (next_cursor) into one document, so `--json` carries every note with
// its stamps. Nobody concludes a note: the wrap marks it, and what needs a person goes to a work item.

import { api, decode, marshal, type GoType } from '../../../../contract/index.ts';
import { WrappedError } from '@polyforge/kernel';
import { goQuote } from '@polyforge/pf-core/gostd';
import type { CliContext } from '../../../../../apps/pf/src/kernel/context.ts';
import { parseCommandArgs, subFlags } from '../../../../../apps/pf/src/kernel/flag.ts';
import type { Op } from '../../../../../apps/pf/src/kernel/op.ts';
import { printJSON } from '../../../../../apps/pf/src/render/index.ts';

/** fileNoteList's input: one work item's notes (ref), or the notes the filter selects across work items. */
export interface FileNoteListInput {
  ref?: string;
  project?: string;
  milestone?: string;
  state?: string;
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
    const p = pageOf(await ctx.hub.listNotesRaw({ project: f.project, milestone: f.milestone, state: f.state, after }), 'file note list');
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
  const milestone = f.string('milestone', '', "only this milestone's work items");
  const state = f.string('state', '', 'only this state: open, handled, follow_up, dropped');
  const rest = parseCommandArgs(f, args);
  if (rest.length > 1) throw new Error('file note list: expected at most one work item id');
  const ref = rest[0] ?? '';
  if (ref !== '' && (project.value || milestone.value || state.value)) {
    throw new Error("file note list: a work item's notes take no filter");
  }
  if (ref !== '') cli.bindRef(ref);
  cli.bindProject(project.value);
  const l = await fileNoteList(await cli.opContext(), { ref, project: project.value, milestone: milestone.value, state: state.value });
  if (cli.json) {
    printJSON(cli.stdout, marshal(api.RunNotesList, l));
    return;
  }
  renderList(cli, l);
}

/** `pf file note list`. */
export async function runNote(cli: CliContext, args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (sub === 'list') return runList(cli, rest);
  throw new Error(`file note: expected list, not ${goQuote(sub ?? '')} (see \`pf help file\`)`);
}
