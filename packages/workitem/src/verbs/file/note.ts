import { api, decode, type GoType } from '@polyforge/contract/host';
import { WrappedError } from '@polyforge/kernel';
import type { Op } from '../context.ts';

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
