// wi.ts — the work-item cells several verbs render (polyforge#286 dev.29
// C1, C2, C5 and C6, one copy since CDEDUP; Go: internal/common/api
// DisplayName, internal/polyforge/cli/render.go waitingText/waitingSplit,
// internal/polyforge/watcher/render.go LeaseProjectionLine/LeaseKeysText):
// the display name, the landing-lock wait and the waiting-for list.

import type { api } from '../../../../packages/contract/index.ts';

/** api.DisplayName: the slug, else the id. */
export function displayName(slug: string | undefined | null, id: string | undefined | null): string {
  return slug ? slug : (id ?? '');
}

/** api.LeaseProjection.State values (internal/common/api/landing_lock.go). */
export const LeaseWaiting = 'waiting';
export const LeaseStale = 'stale';
export const LeaseUnavailable = 'unavailable';

/** watcher.LeaseProjectionLine: one ticket's landing-lock projection (polyforge#249 Q11); "" when it waits on no lock. */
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

/** watcher.landingPositions: the 1-based queue positions in key order, "#3", "#1,#3"; "#?" when no key holds a position. */
function landingPositions(l: api.LeaseProjection): string {
  const out: string[] = [];
  for (const k of l.keys ?? []) {
    const pos = k.position ?? 0;
    if (pos < 1) continue;
    out.push('#' + String(pos));
  }
  return out.length === 0 ? '#?' : out.join(',');
}

/** watcher.LeaseKeysText: "repo (branch)" per lock key, comma separated ("" = none); never a holder. */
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
