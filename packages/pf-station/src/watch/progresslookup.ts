// progresslookup.ts — the caller half of the cross-machine query face (polyforge#286 dev.29 E3). Go:
// internal/polyforge/daemon/progresslookup.go. The fixed decision order lives here:
//
//  1. local queue/job/capsule -> local snapshot (no remote call)
//  2. aihub cannot resolve the WI -> CORE-404
//  3. queued/terminal/paused -> local hub-data snapshot (no remote call)
//  4. running/blocked held by this machine without a local job -> local registered-window snapshot
//  5. running/blocked, fresh holder != this machine -> signed 5 s query and the holder's snapshot plus
//     holder_machine, served from the remote-snapshot cache for remoteSnapTTL (A3)
//  6. stale holder -> CORE-504 (never stale data)
//  7. deregistered holder -> CORE-410
//  8. holder without the capability -> CORE-501
//
// Reach: GET /jobs/{wi}/artifact refuses a step token DAEMON-403 (Go stepOriginRefusal); a task token and the user
// face read. The relay runs on the Cell's own signed machine face: no credential leaves the station.

import { ERROR_CODES, api, decode, marshal, protocol, wistatus } from '../../../contract/index.ts';
import { asPfError, PfError, errorText } from '@polyforge/kernel';
import * as gostd from '@polyforge/pf-core/gostd';
import { stepOriginRefusal } from '../../../../apps/station/src/guard/index.ts';
import { answerError, answerJSON, type RouteHandler } from '../../../../apps/station/src/routes/index.ts';
import { contextOf, type WatchHubContext, type WatchCtx, type WatchDeps } from './deps.ts';
import { readArtifact } from './query.ts';
import { holdsWI, queryGet, queryValues } from './util.ts';
import { LeaseNone, leaseWaiting } from './watchsnap.ts';

/**
 * The remote-snapshot cache (A3). A resident `pf watch` polls every 2 s, and every poll of a WI held elsewhere used
 * to cost the holder a signed relay: ≈300 per 605 s relay window per watcher, close to aihub's 320-per-member budget
 * and two thirds of its 448-per-holder one. With the cache one station Cell relays a WI at most once per
 * remoteSnapTTL however many chats and watchers poll it — ≤61 per window. 10 s is five watcher polls: remote
 * progress, and a remote human-decision wake, lag by at most 10 s. remoteSnapCap bounds memory (each snapshot's
 * events are bounded by observe.HistoryCap); expired entries are swept on every store and the oldest entry is evicted
 * at the cap.
 */
export const remoteSnapTTL = 10_000;
export const remoteSnapCap = 64;

/** One cached relay: the WI's aihub status and updated_at at the relay, when, and the holder's snapshot. */
interface RemoteSnapEntry {
  status: string;
  updatedAt: string;
  at: number;
  snap: protocol.WatchSnapshot;
}

/**
 * Go remoteSnapCache: the last relayed snapshot per WI. An entry is served only while it is younger than the TTL AND
 * the WI's aihub status and updated_at still equal what they were at the relay, so any aihub-visible change misses
 * and relays again. Only successful relays are stored: an error is never cached. A served snapshot is the entry's
 * own object: callers only encode it.
 */
export class RemoteSnapCache {
  readonly ttlMs: number;
  readonly maxEntries: number;
  /** the clock (tests inject one) */
  now: () => Date;
  readonly entries = new Map<string, RemoteSnapEntry>();

  constructor(ttlMs: number, maxEntries: number, now: () => Date = () => new Date()) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.now = now;
  }

  /** Go get: the cached snapshot for item, dropping an entry that expired or no longer matches its aihub state. */
  get(item: api.WorkItem): protocol.WatchSnapshot | null {
    const e = this.entries.get(item.id);
    if (e === undefined) return null;
    if (this.now().getTime() - e.at >= this.ttlMs || e.status !== item.status || e.updatedAt !== item.updated_at) {
      this.entries.delete(item.id);
      return null;
    }
    return e.snap;
  }

  /** Go put: one successful relay, sweeping expired entries first and evicting the oldest at the cap. */
  put(item: api.WorkItem, snap: protocol.WatchSnapshot): void {
    const now = this.now().getTime();
    for (const [id, e] of this.entries) if (now - e.at >= this.ttlMs) this.entries.delete(id);
    if (!this.entries.has(item.id) && this.entries.size >= this.maxEntries) {
      let oldest = '';
      let oldestAt = 0;
      for (const [id, e] of this.entries) {
        if (oldest === '' || e.at < oldestAt) [oldest, oldestAt] = [id, e.at];
      }
      this.entries.delete(oldest);
    }
    this.entries.set(item.id, { status: item.status, updatedAt: item.updated_at, at: now, snap });
  }

  /** Go drop: forgets wi's entry (the local side knows the WI is no longer a remote running/blocked one). */
  drop(wi: string): void {
    this.entries.delete(wi);
  }
}

/** The statuses whose snapshot the holder answers (the hub's progress query serves the same three). */
const relayedStatuses: readonly string[] = [wistatus.StatusRunning, wistatus.StatusWrapping, wistatus.StatusParked];

/** Go wouldRemote: the snapshot would be relayed from the holder (a running/wrapping/parked WI the Cell neither runs nor queues). */
export function wouldRemote(cell: Pick<WatchHubContext, 'face' | 'faceAvailable'>, item: api.WorkItem | null, local: protocol.WatchSnapshot): boolean {
  if (item === null || local.known || local.queued) return false;
  if (!relayedStatuses.includes(item.status)) return false;
  return cell.face() !== null && cell.faceAvailable();
}

/**
 * Go maybeRemoteSnapshot: the holder's snapshot (plus holder_machine) of a WI held elsewhere, else local. Throws the
 * typed refusal of a failed relay; a stale or unanswering holder with landing-lock evidence answers the lock-only
 * partial snapshot instead (Q3).
 */
export async function maybeRemoteSnapshot(
  ctx: WatchCtx,
  snaps: RemoteSnapCache,
  item: api.WorkItem | null,
  local: protocol.WatchSnapshot,
): Promise<protocol.WatchSnapshot> {
  // A WI the local side knows is not remote — a local job or queue entry, queued/terminal/paused at aihub, or no face
  // — never reads the cache, and its entry goes.
  if (!wouldRemote(ctx.cell, item, local)) {
    if (item !== null) snaps.drop(item.id);
    return local;
  }
  const it = item!;
  const cached = snaps.get(it);
  if (cached !== null) return cached;
  const client = ctx.cell.face()!;
  let ans: api.QueryAnswerBody;
  try {
    ans = await client.progressQuery(it.id, '');
  } catch (err) {
    const ae = asPfError(err);
    if (ae !== null) {
      switch (ae.code) {
        case ERROR_CODES.ErrCoreStaleHolder:
        case ERROR_CODES.ErrCoreUpstream:
          // Q3: the remote progress is unavailable, but the hub record (and its landing lock) is readable. Answer
          // the lock-only partial snapshot with a controlled error, never a fabricated known=true or an execution
          // block; no lock evidence keeps the typed error.
          if (leaseLockOf(local, it) !== null) return lockOnlySnapshot(local, it, ae.code);
          throw ae;
      }
      throw ae;
    }
    throw err;
  }
  if (ans.local) return local; // this machine is the holder but has no job yet
  const raw = rawText(ans.snapshot);
  if (raw === '') return local;
  let remote: protocol.WatchSnapshot;
  try {
    remote = decode(protocol.WatchSnapshot, raw) ?? ({} as protocol.WatchSnapshot);
  } catch (e) {
    throw new PfError(ERROR_CODES.ErrDaemonInternal, 'relayed snapshot is unreadable: ' + errorText(e));
  }
  remote.holder_machine = ans.holder_machine;
  snaps.put(it, remote);
  return remote;
}

/** A json.RawMessage field as decoded (GoRawJSON, or absent): its text, "" when empty. */
function rawText(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'object' && 'text' in v && typeof (v as { text: unknown }).text === 'string') return (v as { text: string }).text;
  return JSON.stringify(v);
}

/** Go strconv.Quote (fmt %q). */
const goQuote = gostd.goQuote;

/**
 * Go artifactRoute: GET /jobs/{wi}/artifact?path=<relpath> — the same gate and decision order as progress, never
 * cached (an artifact is fetched on demand, not polled — A3). A local hit answers from its own capsule first (no
 * aihub dependency); a queued/terminal WI answers only the pointer; only a running/blocked WI held elsewhere is
 * relayed.
 */
export function artifactRoute(deps: WatchDeps): RouteHandler {
  return async (req) => {
    const wi = req.params.wi!;
    // The artifact face is never reachable from a step process.
    const reason = stepOriginRefusal(req.method, `/jobs/${wi}/artifact`, req.identity);
    if (reason !== '') return answerError(ERROR_CODES.ErrDaemonForbidden, reason);
    const rel = queryGet(queryValues(req.rawQuery), 'path');
    const ctx = contextOf(deps, req.hub);
    const { cell } = ctx;
    let [canonical, item] = await ctx.fns.resolveWI(cell, wi);
    if (canonical === '') canonical = wi;
    // 1. local hit first: a local job or queue entry answers from its own capsule without asking aihub and without
    // a remote call.
    if (holdsWI(cell, canonical) || holdsWI(cell, wi)) {
      const c = cell.rt.resolve(canonical);
      if (c !== '') canonical = c;
      return answerJSON(200, marshal(api.ArtifactAnswer, await readArtifact(ctx, canonical, rel)));
    }
    // 2. aihub could not resolve the work item.
    if (item === null) return answerError(ERROR_CODES.ErrCoreNotFound, `work item ${wi} is unknown or unreadable at aihub`);
    // 3. in preparation or terminal: the pointer only, never content.
    if (!relayedStatuses.includes(item.status)) {
      return answerJSON(200, marshal(api.ArtifactAnswer, { work_item: canonical, slug: item.slug, status: item.status, pointer: true, path: rel }));
    }
    // 4-8. running/wrapping/parked: the holder answers; typed refusals surface.
    const client = cell.face();
    if (client === null || !cell.faceAvailable()) {
      return answerError(ERROR_CODES.ErrCoreUnsupported, 'this machine cannot relay a cross-machine artifact query');
    }
    const ans: api.QueryAnswerBody = await client.progressQuery(item.id, rel);
    if (ans.local) {
      // This machine is the holder but holds no local job/capsule.
      return answerError(ERROR_CODES.ErrCoreNotFound, `work item ${canonical} is not held by machine ${cell.machineID}`);
    }
    if (!ans.artifact) return answerError(ERROR_CODES.ErrCoreNotFound, `artifact ${goQuote(rel)} is unavailable from the holder`);
    return answerJSON(200, marshal(api.ArtifactAnswer, ans.artifact));
  };
}

/**
 * Go leaseLockOf: the freshest landing-lock evidence a partial watch may keep — the local snapshot's own projection
 * (built from the same hub read) or the hub item's.
 */
export function leaseLockOf(local: protocol.WatchSnapshot, item: api.WorkItem | null): api.LeaseProjection | null {
  const ll = local.landing_lock;
  if (ll && (leaseWaiting(ll) || ll.state === LeaseNone)) return ll;
  if (item?.landing_lock) return item.landing_lock;
  return null;
}

/**
 * Go lockOnlySnapshot: the partial watch answer of Q3 — the ticket's identity and its independently readable landing
 * lock, with a controlled progress_error and no execution/known fabrication.
 */
export function lockOnlySnapshot(local: protocol.WatchSnapshot, item: api.WorkItem | null, code: string): protocol.WatchSnapshot {
  const snap: protocol.WatchSnapshot = {
    work_item: local.work_item,
    slug: local.slug ?? '',
    known: false,
    landing_lock: leaseLockOf(local, item),
    lock_only: true,
    progress_error: code,
    events: [],
    last_seq: 0,
  };
  if (item !== null) {
    if (snap.work_item === '') snap.work_item = item.id;
    if (!snap.slug) snap.slug = item.slug;
    snap.hub_status = item.status;
  }
  return snap;
}
