import type { api } from '@polyforge/contract/host';

export { displayName } from '@polyforge/workitem';

export const LeaseWaiting = 'waiting';
export const LeaseStale = 'stale';
export const LeaseUnavailable = 'unavailable';

/** "" when the ticket waits on no lock. */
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

/** The 1-based queue positions in key order, "#3", "#1,#3"; "#?" when no key holds a position. */
function landingPositions(l: api.LeaseProjection): string {
  const out: string[] = [];
  for (const k of l.keys ?? []) {
    const pos = k.position ?? 0;
    if (pos < 1) continue;
    out.push('#' + String(pos));
  }
  return out.length === 0 ? '#?' : out.join(',');
}

/** "repo (branch)" per lock key, comma separated ("" = none); never a holder. */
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

export { waitingSplit, waitingText, waitingViaChild } from '@polyforge/workitem';
