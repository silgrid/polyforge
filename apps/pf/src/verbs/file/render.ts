// render.ts — the work-item faces `pf file` prints (polyforge#286 dev.29 C1;
// Go: internal/polyforge/cli/render.go renderWIDetail, renderDeps,
// renderComment, depsView; the landing-lock and waiting-for cells are
// src/shared/wi.ts).
// A decoded field the body left out is undefined here where Go has its zero
// value; every reader below treats the two alike.

import type { api, cli } from '../../../../../packages/contract/index.ts';
import type { Writer } from '../../kernel/flag.ts';
import { nullable, orDash } from '../../render/index.ts';
import { leaseKeysText, leaseProjectionLine, waitingSplit, waitingText } from '../../shared/wi.ts';

/** One edge of the dependency view (render.go depEdge). */
export interface DepEdge {
  wi_id?: string;
  kind?: string;
  slug?: string;
  status?: string;
}

/** The two-sided dependency view, GET /work-items/{id}/dependencies (render.go depsView). */
export interface DepsView {
  blocking?: DepEdge[] | null;
  blocked_by?: DepEdge[] | null;
}

export function readDeps(source: string): DepsView {
  const doc = JSON.parse(source) ?? {};
  if (typeof doc !== 'object' || Array.isArray(doc)) throw new Error('expected dependencies');
  for (const edges of [doc.blocking, doc.blocked_by]) {
    if (edges == null) continue;
    if (!Array.isArray(edges)) throw new Error('expected dependency edges');
    for (const edge of edges) {
      if (!edge || typeof edge !== 'object' || Array.isArray(edge) ||
        [edge.wi_id, edge.kind, edge.slug, edge.status].some(v => v != null && typeof v !== 'string')) throw new Error('invalid dependency edge');
    }
  }
  return doc;
}

/** render.go renderDeps: the `blocks` edges of a work item (the only kind the CLI shows); null renders nothing. */
export function renderDeps(w: Writer, d: DepsView | null): void {
  if (d === null) return;
  const side = (edges: readonly DepEdge[] | null | undefined): string => {
    const parts: string[] = [];
    for (const e of edges ?? []) {
      if (e.kind !== 'blocks') continue;
      const name = e.slug ? e.slug : (e.wi_id ?? '');
      parts.push(`${name} (${orDash(e.status ?? '')})`);
    }
    return parts.length === 0 ? '-' : parts.join(', ');
  };
  w.write(`  dependencies:\n    after:  ${side(d.blocked_by)}\n    before: ${side(d.blocking)}\n`);
}

/** render.go renderWIDetail: the detail record, with the session block whenever the body carries it. */
export function renderWIDetail(w: Writer, wi: cli.WIView): void {
  const id = wi.id ?? '';
  const name = wi.slug ? wi.slug : id;
  let b = `${name} (${id})\n`;
  b += `  status:   ${wi.status ?? ''} (priority ${wi.priority ?? ''})\n`;
  b += `  project:  ${wi.project ?? ''}\n`;
  b += `  goal:     ${wi.goal ?? ''}\n`;
  if (wi.milestone !== null && wi.milestone !== undefined) b += `  milestone: ${wi.milestone}\n`;
  if (wi.labels && wi.labels.length > 0) b += `  labels:   ${wi.labels.join(',')}\n`;
  b += `  bundle:   ${nullable(wi.bundle_name)}\n`;
  if (wi.assignee !== null && wi.assignee !== undefined) b += `  assignee: ${wi.assignee}\n`;
  if (wi.waiting_on !== null && wi.waiting_on !== undefined) b += `  waiting:  ${wi.waiting_on}\n`;
  const line = leaseProjectionLine(wi.landing_lock);
  if (line !== '') {
    b += `  landing:  ${line}`;
    const keys = leaseKeysText(wi.landing_lock);
    if (keys !== '') b += ` — ${keys}`;
    b += '\n';
  }
  if (wi.waiting_for && wi.waiting_for.length > 0) {
    const { edges, children } = waitingSplit(wi.waiting_for);
    const ways: string[] = [];
    if (edges.length > 0) ways.push('`pf file dep rm` removes an edge');
    if (children.length > 0) ways.push('`pf file edit <child> --parent ""` detaches a child');
    b += `  waiting-for: ${waitingText(wi.waiting_for)} (only a wrapped blocker releases; ${ways.join(', ')})\n`;
  }
  if (wi.session_fingerprint) {
    b += `  session:  ${wi.session_fingerprint}`;
    if (wi.session_machine) b += ` (machine ${orDash(wi.session_machine)})`;
    if (wi.session_started_at) b += ` since ${wi.session_started_at}`;
    b += '\n';
  }
  if (wi.clean_pause) b += '  clean-pause: yes (operator pause; restart will not auto-resume)\n';
  b += `  created:  ${wi.created_at ?? ''}\n`;
  if (wi.closed_at !== null && wi.closed_at !== undefined) b += `  closed:   ${wi.closed_at}\n`;
  if (wi.comments && wi.comments.length > 0) {
    b += `  comments: ${wi.comments.length}\n`;
    for (const c of wi.comments) {
      const reply = c.reply_to ? '  reply-to ' + c.reply_to : '';
      b += `    ${c.id ?? ''}  ${c.created_at ?? ''}  ${c.author ?? ''}${reply}\n`;
      for (const l of (c.body ?? '').split('\n')) b += `      ${l}\n`;
    }
  }
  w.write(b);
}

/** The event list `file show --events` appends: one line per event, the payload as compact JSON unless empty. */
export function renderEvents(w: Writer, events: unknown): void {
  const list = Array.isArray(events) ? (events as Array<Record<string, unknown>>) : [];
  let b = `  events: ${list.length}\n`;
  for (const e of list) {
    const actor = typeof e['actor'] === 'string' && e['actor'] !== '' ? e['actor'] : '-';
    const payload = e['payload'] === undefined || e['payload'] === null ? '' : JSON.stringify(e['payload']);
    b += `    ${String(e['created_at'] ?? '')}  ${String(e['type'] ?? '')}  ${actor}`;
    b += payload === '' || payload === '{}' ? '\n' : `  ${payload}\n`;
  }
  w.write(b);
}

/** render.go renderComment: one stored comment (the append's answer). */
export function renderComment(w: Writer, c: api.Comment): void {
  let b = `comment ${c.id ?? ''}\n`;
  b += `  author:   ${c.author ?? ''}\n`;
  b += `  created:  ${c.created_at ?? ''}\n`;
  if (c.reply_to) b += `  reply-to: ${c.reply_to}\n`;
  b += '  body:\n';
  for (const l of (c.body ?? '').split('\n')) b += `    ${l}\n`;
  w.write(b);
}
