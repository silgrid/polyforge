// render.ts — the work-item faces `pf file` prints (polyforge#286 dev.29 C1;
// Go: internal/polyforge/cli/render.go renderWIDetail, renderDeps,
// renderComment, depsView, waitingText/waitingSplit, and
// internal/polyforge/watcher/render.go LeaseProjectionLine/LeaseKeysText).
// A decoded field the body left out is undefined here where Go has its zero
// value; every reader below treats the two alike.

import { api, cli, go, type GoType } from '@polyforge/pf-core/contract';
import type { Writer } from '../../kernel/flag.ts';
import { nullable, orDash } from '../../render/index.ts';

/** api.DisplayName: the slug, else the id. */
export function displayName(slug: string | undefined | null, id: string | undefined | null): string {
  return slug ? slug : (id ?? '');
}

/** api.LeaseProjection.State values (internal/common/api/landing_lock.go). */
export const LeaseWaiting = 'waiting';
export const LeaseStale = 'stale';
export const LeaseUnavailable = 'unavailable';

/** watcher.LeaseProjectionLine: the landing-lock wait of a projection ("" = nothing to show). */
export function leaseProjectionLine(l: api.LeaseProjection | null | undefined): string {
  if (!l) return '';
  switch (l.state) {
    case LeaseUnavailable:
      return '锁状态不可用（读取不到锁快照）';
    case LeaseStale:
      if (!l.keys || l.keys.length === 0) return '';
      return '等待合入锁 ' + landingPositions(l) + '（陈旧）';
    case LeaseWaiting:
      if (!l.keys || l.keys.length === 0) return '';
      return '等待合入锁 ' + landingPositions(l);
  }
  return '';
}

/** watcher.landingPositions: "#3", "#1,#3", "#?" when no key holds a position. */
function landingPositions(l: api.LeaseProjection): string {
  const out: string[] = [];
  for (const k of l.keys ?? []) {
    const pos = k.position ?? 0;
    if (pos < 1) continue;
    out.push('#' + String(pos));
  }
  return out.length === 0 ? '#?' : out.join(',');
}

/** watcher.LeaseKeysText: "repo (branch)" per key, comma separated ("" = none). */
export function leaseKeysText(l: api.LeaseProjection | null | undefined): string {
  if (!l || !l.keys || l.keys.length === 0) return '';
  return l.keys
    .map((k) => {
      let line = k.repo ?? '';
      if (k.branch) line += ' (' + k.branch + ')';
      return line;
    })
    .join(', ');
}

/** waiting_for's via for a child of a bundle-bound parent (render.go waitingViaChild). */
export const waitingViaChild = 'child';

/** render.go waitingText: "polyforge#3 (running), polyforge#5 (child, failed)". */
export function waitingText(list: readonly api.WaitingBlocker[]): string {
  return list.map((b) => (b.via === waitingViaChild ? `${b.slug ?? ''} (child, ${b.status ?? ''})` : `${b.slug ?? ''} (${b.status ?? ''})`)).join(', ');
}

/** render.go waitingSplit: the slugs of the `blocks` blockers and of the children, each in list order. */
export function waitingSplit(list: readonly api.WaitingBlocker[]): { edges: string[]; children: string[] } {
  const edges: string[] = [];
  const children: string[] = [];
  for (const b of list) (b.via === waitingViaChild ? children : edges).push(b.slug ?? '');
  return { edges, children };
}

/** One edge of the dependency view (render.go depEdge). */
export interface DepEdge {
  wi_id?: string;
  kind?: string;
  slug?: string;
  status?: string;
}
const DepEdge: GoType<DepEdge> = go.struct<DepEdge>('cli.depEdge', () => [
  go.field('wi_id', go.string),
  go.field('kind', go.string),
  go.field('slug', go.string),
  go.field('status', go.string),
]);

/** The two-sided dependency view, GET /work-items/{id}/dependencies (render.go depsView). */
export interface DepsView {
  blocking?: DepEdge[] | null;
  blocked_by?: DepEdge[] | null;
}
export const DepsView: GoType<DepsView> = go.struct<DepsView>('cli.depsView', () => [
  go.field('blocking', go.slice(DepEdge)),
  go.field('blocked_by', go.slice(DepEdge)),
]);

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
