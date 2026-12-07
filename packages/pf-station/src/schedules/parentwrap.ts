// parentwrap.ts — the built-in parent-wrap: a planning ticket (no lane) that is ready, has children and whose
// children all finished with none failed is closed done through the hub's wrap door, its note a mechanical summary
// of the children (each one's slug, goal, end status and the first line of its wrap_report conclusion). A failed
// child leaves the parent to a person; so does a parent this host's operator may not wrap (the door's reporter,
// maintainer or admin gate). The door itself refuses a parent whose children are not all terminal or that someone
// else closed first, so hosts looking at once close it once. A run never rejects; a skip is logged once per cause.

import { ERROR_CODES, wistatus, type api } from '@polyforge/pf-core/contract';
import { asPfError, errorText } from '@polyforge/pf-core/errors';
import type { BuiltinRun } from './landingbatches.ts';

export const BuiltinParentWrap = 'parent-wrap';

/** One page of a project's ready list. */
const pageLimit = 200;
/** The note's bound: rows past it are counted, not listed. */
export const ParentWrapNoteMax = 8 * 1024;
/** A conclusion's first line is cut to this many characters. */
const conclusionMax = 200;

/** The AIHub calls a look makes (the Cell's own client; pf-core AihubClient satisfies it). */
export interface ParentWrapHub {
  listWorkItemSummariesRaw(f: { project?: string; status?: string; limit?: number; after?: string }): Promise<Buffer | null>;
  listChildren(parentID: string): Promise<api.WorkItem[] | null>;
  wrapWorkItem(id: string, req: api.WrapRequest): Promise<Buffer | null>;
}

export interface ParentWrapDeps {
  hub: ParentWrapHub;
  log(line: string): void;
}

interface SummaryRow {
  id: string;
  slug: string;
  bundle_name?: string | null;
  child_count?: number;
}

const terminal = new Set<string>([wistatus.StatusDone, wistatus.StatusCanceled, wistatus.StatusFailed]);

function conclusionOf(w: api.WorkItem): string {
  const rep = (w.attrs ?? {})['wrap_report'];
  if (rep === null || typeof rep !== 'object' || Array.isArray(rep)) return '';
  const c = (rep as Record<string, unknown>).conclusion;
  if (typeof c !== 'string') return '';
  const line = c.trim().split('\n')[0]!.trim();
  return line.length > conclusionMax ? line.slice(0, conclusionMax) + '…' : line;
}

/** parentWrapNote: the wrap note of a parent whose children all finished — counts by status, then one row each. */
export function parentWrapNote(name: string, children: readonly api.WorkItem[]): string {
  const counts = new Map<string, number>();
  for (const c of children) counts.set(c.status, (counts.get(c.status) ?? 0) + 1);
  const head = `由内置定时任务 ${name} 收尾：${children.length} 张子票都已结束（${[...counts.entries()].sort().map(([s, n]) => `${s} ${n}`).join('、')}）。`;
  const rows = [...children].sort((a, b) => a.seq - b.seq).map((c) => {
    const conclusion = conclusionOf(c);
    return `- ${c.slug || c.id} ${c.goal}（${c.status}）${conclusion !== '' ? `：${conclusion}` : ''}`;
  });
  const out = [head, ''];
  let size = Buffer.byteLength(head, 'utf8') + 1;
  for (let i = 0; i < rows.length; i++) {
    const n = Buffer.byteLength(rows[i]!, 'utf8') + 1;
    if (size + n > ParentWrapNoteMax - 64) {
      out.push(`- …另 ${rows.length - i} 张`);
      break;
    }
    out.push(rows[i]!);
    size += n;
  }
  return out.join('\n');
}

/** parentWrap: the handler the scheduler calls once per project. */
export function parentWrap(d: ParentWrapDeps): (run: BuiltinRun) => Promise<void> {
  const said = new Map<string, string>();
  const once = (key: string, line: string): void => {
    if (said.get(key) === line) return;
    said.set(key, line);
    d.log(line);
  };
  return async (run: BuiltinRun): Promise<void> => {
    const project = run.project;
    const rows: SummaryRow[] = [];
    try {
      let after = '';
      for (;;) {
        const raw = await d.hub.listWorkItemSummariesRaw({ project, status: wistatus.StatusReady, limit: pageLimit, ...(after !== '' ? { after } : {}) });
        const page = JSON.parse(raw === null ? '{}' : raw.toString('utf8')) as { items?: SummaryRow[] | null; next_cursor?: string };
        rows.push(...(page.items ?? []));
        after = page.next_cursor ?? '';
        if (after === '') break;
      }
      said.delete(`list:${project}`);
    } catch (err) {
      once(`list:${project}`, `daemon: schedule ${run.name} (${project}): the ready list could not be read: ${errorText(err)}`);
      return;
    }
    for (const r of rows) {
      if ((r.bundle_name ?? '') !== '' || (r.child_count ?? 0) === 0) continue;
      try {
        const children = (await d.hub.listChildren(r.id)) ?? [];
        if (children.length === 0 || children.some((c) => !terminal.has(c.status))) continue;
        const failed = children.filter((c) => c.status === wistatus.StatusFailed);
        if (failed.length > 0) {
          once(r.id, `daemon: schedule ${run.name} (${project}): ${r.slug} is left to a person: child ticket(s) ${failed.map((c) => c.slug || c.id).join(', ')} failed`);
          continue;
        }
        await d.hub.wrapWorkItem(r.id, { note: parentWrapNote(run.name, children) });
        said.delete(r.id);
        d.log(`daemon: schedule ${run.name} (${project}): ${r.slug} → done (its ${children.length} child ticket(s) all finished)`);
      } catch (err) {
        const code = asPfError(err)?.code ?? '';
        if (code === ERROR_CODES.ErrCoreConflict || code === ERROR_CODES.ErrCoreGone) continue;
        if (code === ERROR_CODES.ErrAuthForbidden) {
          once(r.id, `daemon: schedule ${run.name} (${project}): ${r.slug} is left to a person: this host's operator may not wrap it (its reporter, a maintainer or an admin may)`);
          continue;
        }
        once(r.id, `daemon: schedule ${run.name} (${project}): ${r.slug}: ${errorText(err)}`);
      }
    }
  };
}
