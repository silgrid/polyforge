// landing.ts — the station's landing-lock manager (polyforge#245; polyforge#286 dev.29 E4). Go:
// internal/polyforge/daemon/landing.go. It owns the station's leases of the generic lease base: the lane-declared
// `lease_interval` (develop and epic) holds them across steps, and a single-dispatch merge lock (micro's merge, a
// lane's revert step) holds them for one dispatch. The plaintext grant tokens live here only — never in the capsule,
// an event, a log or a step process; the private request journal (pf-core LeaseJournal, 0600) carries the request
// ids a restart needs to release by request id (decided Q6/Q9).
//
// Reach: station code only. A step reaches the manager through `pf step lock-check` (the station's /step/call, E1,
// which calls check): it renews and refuses without ever exposing a token. The aihub lease routes are signed machine
// routes; the station's client is the one caller.

import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { LeaseJournal, type AihubClient } from '@polyforge/pf-core/aihub';
import { CapsuleJSON, Identity } from '@polyforge/pf-core/capsule';
import { compareGo, goQuote, parseRFC3339Nano } from '@polyforge/pf-core/gostd';
import { decode, go, type api } from '@polyforge/pf-core/contract';
import { asPfError, WrappedError, errorText } from '@polyforge/pf-core/errors';
import type { driver } from '@polyforge/pf-engine/seams';
import { command } from '@polyforge/pf-engine/taskrepo';

/** Go leaseKind / leaseJournalFile: the generic lease base's landing kind and the journal under the data dir. */
export const leaseKind = 'landing';
export const leaseJournalFile = 'landing-leases.json';

/** Go leaseRenewEvery / leasePollEvery: the decided Q1 timings (the lease TTL is the server's). */
export const leaseRenewEveryMs = 30_000;
export const leasePollEveryMs = 5_000;

/** Go coreStatus*: the wire statuses of api.LeaseGrant. */
export const coreStatusGranted = 'granted';
export const coreStatusHeld = 'held';
export const coreStatusQueued = 'queued';

/** Go leaseHub: the client face the manager needs (pf-core AihubClient satisfies it; tests bind a fake). */
export type LeaseHub = Pick<AihubClient, 'acquireLease' | 'renewLease' | 'releaseLease' | 'lookupLease'>;

/** The manager's knobs: the protocol's timings (tests shorten them) and the clock. */
export interface LeaseManagerOptions {
  pollMs?: number;
  renewEveryMs?: number;
  ttlMs?: number;
  now?: () => Date;
}

/** Go leaseHoldGroup: one held lease group, with the events' non-secret face (cycle id and keys). */
export type LeaseHold = driver.IntervalLease & driver.LeaseCycleInfo;

/**
 * The manager's face the station binds (Go: the *leaseManager, whose nil receiver refuses): the driver's
 * IntervalLeases, the forge's single-dispatch hold, the lock-check's check and the release by work item.
 */
export interface Leases extends driver.IntervalLeases {
  hold(signal: AbortSignal, wi: string, capsuleDir: string, repos: string[], queued: ((q: driver.LeaseQueue) => void) | null): Promise<LeaseHold>;
  /** Go HoldRepo: one repository's lease for one dispatch; answers its release (idempotent) */
  holdRepo(signal: AbortSignal, wi: string, capsuleDir: string, repo: string): Promise<() => void>;
  /** Go Check: renews one held repository's lease; resolves only when the ticket still holds it (`pf step lock-check`) */
  check(signal: AbortSignal, wi: string, repo: string): Promise<void>;
  /** Go Release: gives wi's whole group back (idempotent) */
  release(wi: string): void;
}

/** Go leaseHeld: one acquired lease of one repository (the token lives here only). */
interface LeaseHeld {
  repo: string;
  requestID: string;
  key: string;
  token: string;
  /** the queue facts the driver's events carry (polyforge#249 Q15); non-secret */
  position: number;
  since: Date | null;
  queuedMs: number;
}

/** Go leaseCycle: one work item's live lease group — its held repositories, the renew loop and the lost-lease state. */
class LeaseCycle {
  readonly wi: string;
  readonly cycle: string;
  leases = new Map<string, LeaseHeld>();
  /** the lost-lease state: once set, no new merge may be checked and the driver releases the whole group (Q7) */
  err: Error | null = null;
  /** the renew loop (Go: the ticker goroutine); null once stopped */
  timer: NodeJS.Timeout | null = null;
  /** the renewal under way, if any (Go: <-c.done waits it out) */
  renewing: Promise<void> | null = null;
  /** a tick that came while a renewal was under way (Go's ticker keeps one) */
  pendingTick = false;

  constructor(wi: string, cycle: string) {
    this.wi = wi;
    this.cycle = cycle;
  }
  setErr(err: Error): void {
    if (this.err === null) this.err = err;
  }
}

const noAihub = 'this daemon has no aihub client for the landing lock: upgrade or configure the daemon\'s aihub connection';

/** Go leaseManager. */
export class LeaseManager implements Leases {
  readonly #hub: LeaseHub;
  readonly #journal: LeaseJournal;
  readonly #pollMs: number;
  readonly #renewEveryMs: number;
  readonly #cycles = new Map<string, LeaseCycle>();
  #recovered = false;
  /** releases started and not yet answered, per work item (Go's release blocks until they are) */
  readonly #releasing = new Map<string, Set<Promise<void>>>();
  /** per work item, its acquisitions waiting in the server's queue now */
  readonly #queued = new Map<string, number>();

  constructor(hub: LeaseHub, journalPath: string, opts?: LeaseManagerOptions) {
    this.#hub = hub;
    this.#journal = new LeaseJournal(journalPath);
    this.#pollMs = opts?.pollMs ?? leasePollEveryMs;
    this.#renewEveryMs = opts?.renewEveryMs ?? leaseRenewEveryMs;
    // ttlMs and now: the protocol's TTL is the server's; Go keeps both fields and reads neither
  }
  /**
   * Go Hold: acquires (waiting in the server's FIFO queue) the landing lease of every repo at the ticket's target
   * branch, in sorted order; queued hears the queue position while it waits. Held until release; a renewal failure
   * marks it lost (err()).
   */
  async hold(signal: AbortSignal, wi: string, capsuleDir: string, repos: string[], queued: ((q: driver.LeaseQueue) => void) | null): Promise<LeaseHold> {
    await this.#released(wi);
    await this.#recoverOnce();
    const branch = await targetBranchOf(capsuleDir);
    const sorted = leaseRepos(repos);
    const c = this.#cycle(wi);
    for (const repo of sorted) {
      try {
        await this.#acquire(signal, c, branch, repo, queued);
      } catch (err) {
        await this.#releaseCycle(c);
        throw err;
      }
    }
    return new LeaseHoldGroup(c, sorted, (sig) => this.#renewCycle(sig, c), () => this.#track(c.wi, this.#releaseCycle(c)));
  }
  /** Go HoldRepo: one repository's lease for one dispatch (the single-dispatch merge lock, Q4); answers its release. */
  async holdRepo(signal: AbortSignal, wi: string, capsuleDir: string, repo: string): Promise<() => void> {
    await this.#released(wi);
    await this.#recoverOnce();
    const branch = await targetBranchOf(capsuleDir);
    const c = this.#cycle(wi);
    await this.#acquire(signal, c, branch, repo, null);
    let once = false;
    return () => {
      if (once) return;
      once = true;
      this.#track(c.wi, this.#releaseRepo(c, repo));
    };
  }
  /** Go Check: renews one held repository's lease; resolves only when the ticket still holds it */
  async check(signal: AbortSignal, wi: string, repo: string): Promise<void> {
    const c = this.#cycles.get(wi);
    if (c === undefined) throw new Error(`the landing lock of ${wi} is not held by this daemon: no merge may run`);
    if (c.err !== null) throw c.err;
    if (!c.leases.has(repo)) throw new Error(`the landing lock of ${wi} is not held for repository ${goQuote(repo)}: no merge may run`);
    await this.#renewCycle(signal, c);
  }
  /** wi waits in the server's queue for a landing lease now */
  queuedFor(wi: string): boolean {
    return (this.#queued.get(wi) ?? 0) > 0;
  }
  /** Go Release: gives wi's whole group back (idempotent) */
  release(wi: string): void {
    const c = this.#cycles.get(wi);
    if (c !== undefined) this.#track(wi, this.#releaseCycle(c));
  }
  /** Settles once every release started so far reached the server. */
  async drained(): Promise<void> {
    for (;;) {
      const all = [...this.#releasing.values()].flatMap((s) => [...s]);
      if (all.length === 0) return;
      await Promise.all(all);
    }
  }

  /** Waits out the releases of wi already under way (Go: its release returned before the next hold began). */
  async #released(wi: string): Promise<void> {
    for (let s = this.#releasing.get(wi); s !== undefined && s.size > 0; s = this.#releasing.get(wi)) await Promise.all([...s]);
  }

  #track(wi: string, p: Promise<void>): void {
    let s = this.#releasing.get(wi);
    if (s === undefined) this.#releasing.set(wi, (s = new Set()));
    const done = p.catch(() => {}).finally(() => {
      s.delete(done);
      if (s.size === 0 && this.#releasing.get(wi) === s) this.#releasing.delete(wi);
    });
    s.add(done);
  }

  /** Go cycle: the work item's live cycle, created when absent; a lost cycle is never revived (its holder releases it). */
  #cycle(wi: string): LeaseCycle {
    const live = this.#cycles.get(wi);
    if (live !== undefined) {
      if (live.err !== null) throw live.err;
      return live;
    }
    const c = new LeaseCycle(wi, leaseCycleID());
    this.#cycles.set(wi, c);
    this.#startRenewLoop(c);
    return c;
  }

  /**
   * Go acquire: one repository's lease, its request id journaled before the first call (Q9: a crash after the
   * server granted but before the answer loses the token, so the id is the only way back), polling the queue until
   * the server grants it.
   */
  async #acquire(signal: AbortSignal, c: LeaseCycle, branch: string, repo: string, queued: ((q: driver.LeaseQueue) => void) | null): Promise<void> {
    let waiting = false;
    try {
      await this.#acquireQueued(signal, c, branch, repo, (q) => {
        if (!waiting) this.#queued.set(c.wi, (this.#queued.get(c.wi) ?? 0) + 1);
        waiting = true;
        queued?.(q);
      });
    } finally {
      if (waiting) {
        const n = (this.#queued.get(c.wi) ?? 1) - 1;
        if (n <= 0) this.#queued.delete(c.wi);
        else this.#queued.set(c.wi, n);
      }
    }
  }

  async #acquireQueued(signal: AbortSignal, c: LeaseCycle, branch: string, repo: string, queued: (q: driver.LeaseQueue) => void): Promise<void> {
    const rid = leaseRequestID();
    try {
      await this.#journal.add({ request_id: rid, kind: leaseKind, work_item: c.wi, cycle: c.cycle });
    } catch (err) {
      throw new WrappedError(`the landing lock of ${c.wi} could not be journaled (no lease is requested): `, err);
    }
    let position = 0;
    for (;;) {
      let g: api.LeaseGrant;
      try {
        g = await this.#hub.acquireLease(leaseKind, { repo, branch, request_id: rid, work_item: c.wi });
      } catch (err) {
        await this.#withdraw(rid, c.wi, '').catch(() => {});
        throw new WrappedError(`the landing lock of ${repo}/${branch}: `, err);
      }
      switch (g.status) {
        case coreStatusGranted: {
          // Q15: the grant's server stamps are the event facts (since = held_since − queued_ms; the station's wall
          // clock is never used)
          let since: Date | null = null;
          const held = (g.held_since ?? '') === '' ? null : parseRFC3339Nano(g.held_since!);
          if (held !== null) since = new Date(Number((held - BigInt(g.queued_ms ?? 0) * 1_000_000n) / 1_000_000n));
          c.leases.set(repo, { repo, requestID: rid, key: g.key ?? '', token: g.token ?? '', position, since, queuedMs: Number(g.queued_ms ?? 0) });
          return;
        }
        case coreStatusHeld:
          // the answer of the granting poll was lost: the token is unrecoverable — withdraw and void the cycle
          await this.#withdraw(rid, c.wi, g.key ?? '').catch(() => {});
          throw new Error(`the landing lock of ${repo}/${branch} was granted without its token (a lost answer): the cycle is void and re-queues`);
        case coreStatusQueued:
          // the event's position is the first queue position; a later poll does not move the ticket in the display
          if (position === 0) position = g.position ?? 0;
          // the queued answer carries no server time (Q15): no local stamp
          queued({ repo, branch, position: g.position ?? 0, since: null, cycle: c.cycle });
          try {
            await sleep(this.#pollMs, undefined, { signal, ref: false });
          } catch {
            await this.#withdraw(rid, c.wi, g.key ?? '').catch(() => {});
            throw signal.reason;
          }
          break;
        default:
          await this.#withdraw(rid, c.wi, g.key ?? '').catch(() => {});
          throw new Error(`the landing lock of ${repo}/${branch} answered ${goQuote(g.status)}: no lease is held`);
      }
    }
  }

  /** Go withdraw: releases a queued request or a lease by request id (no token); the journal drops the id either way. */
  async #withdraw(rid: string, wi: string, key: string): Promise<void> {
    let failure: unknown = null;
    try {
      await this.#hub.releaseLease(leaseKind, { key, request_id: rid, work_item: wi });
    } catch (err) {
      failure = err;
    }
    await this.#journal.remove(rid).catch(() => {});
    if (failure !== null) throw failure;
  }

  /** Go renewLoop: renews every renewEvery; the first failure voids the whole cycle (Q7) and stops the loop. */
  #startRenewLoop(c: LeaseCycle): void {
    const tick = (): void => {
      if (c.timer === null) return;
      if (c.renewing !== null) {
        c.pendingTick = true;
        return;
      }
      c.renewing = this.#renewCycle(null, c).then(
        () => {
          c.renewing = null;
          if (c.pendingTick && c.timer !== null) {
            c.pendingTick = false;
            tick();
          }
        },
        (err: unknown) => {
          c.renewing = null;
          c.setErr(err instanceof Error ? err : new Error(String(err)));
          this.#stopRenewLoop(c);
        },
      );
    };
    c.timer = setInterval(tick, this.#renewEveryMs);
    c.timer.unref();
  }

  #stopRenewLoop(c: LeaseCycle): void {
    if (c.timer !== null) clearInterval(c.timer);
    c.timer = null;
    c.pendingTick = false;
  }

  /** Go renewCycle: renews every held lease of the cycle; one failure voids the whole group. */
  async #renewCycle(signal: AbortSignal | null, c: LeaseCycle): Promise<void> {
    void signal; // Go passes ctx and never reads it
    if (c.err !== null) throw c.err;
    for (const h of [...c.leases.values()]) {
      try {
        await this.#hub.renewLease(leaseKind, { key: h.key, request_id: h.requestID, work_item: c.wi, token: h.token });
      } catch (err) {
        const lost = new WrappedError(`the landing lock of ${c.wi} was lost (renewing ${h.repo}): `, err);
        c.setErr(lost);
        throw lost;
      }
    }
  }

  /** Go releaseCycle: stops the renew loop and gives every held lease back (by token, else by request id). */
  async #releaseCycle(c: LeaseCycle): Promise<void> {
    if (this.#cycles.get(c.wi) === c) this.#cycles.delete(c.wi);
    this.#stopRenewLoop(c);
    const leases = [...c.leases.values()];
    c.leases = new Map();
    if (c.renewing !== null) await c.renewing.catch(() => {});
    for (const h of leases) await this.#releaseHeld(c.wi, h);
  }

  /** Go releaseRepo: gives one repository of the cycle back, dropping the cycle once it holds nothing. */
  async #releaseRepo(c: LeaseCycle, repo: string): Promise<void> {
    const h = c.leases.get(repo);
    c.leases.delete(repo);
    if (h !== undefined) await this.#releaseHeld(c.wi, h);
    if (c.leases.size === 0) {
      if (this.#cycles.get(c.wi) === c) this.#cycles.delete(c.wi);
      this.#stopRenewLoop(c);
      if (c.renewing !== null) await c.renewing.catch(() => {});
    }
  }

  /**
   * Go releaseHeld: with its token; when that is refused (the lease already expired) the request id alone settles
   * it, and an error keeps the journal entry for the next recovery.
   */
  async #releaseHeld(wi: string, h: LeaseHeld): Promise<void> {
    try {
      await this.#hub.releaseLease(leaseKind, { key: h.key, request_id: h.requestID, work_item: wi, token: h.token });
    } catch {
      try {
        await this.#hub.releaseLease(leaseKind, { key: h.key, request_id: h.requestID, work_item: wi });
      } catch {
        return; // keep the journal entry: the restart's recovery tries again
      }
    }
    await this.#journal.remove(h.requestID).catch(() => {});
  }

  /**
   * Go recoverOnce: releases the grants a previous station left in the journal before any new request queues (Q9):
   * lookup answers the key, then the token-less release frees it; "no such request" drops the entry; any other
   * failure keeps the journal and blocks new cycles.
   */
  async #recoverOnce(): Promise<void> {
    if (this.#recovered) return;
    let entries: Awaited<ReturnType<LeaseJournal['entries']>>;
    try {
      entries = await this.#journal.entries();
    } catch (err) {
      throw new WrappedError('the landing-lock journal could not be read, so no new lease is requested: ', err);
    }
    for (const e of entries) {
      const rid = e.request_id ?? '';
      const wi = e.work_item ?? '';
      let g: api.LeaseGrant;
      try {
        g = await this.#hub.lookupLease(rid, wi);
      } catch (err) {
        if (isLeaseGone(err)) {
          await this.#journal.remove(rid).catch(() => {});
          continue;
        }
        throw new Error(`the landing-lock recovery of request ${rid} (work item ${wi}) could not be confirmed: ${errorText(err)}; the daemon holds no new lease until it is`, { cause: err });
      }
      try {
        await this.#hub.releaseLease(leaseKind, { key: g.key ?? '', request_id: rid, work_item: wi });
      } catch (err) {
        throw new WrappedError(`the landing-lock recovery could not release request ${rid} (work item ${wi}): `, err);
      }
      await this.#journal.remove(rid);
    }
    this.#recovered = true;
  }
}

/** Go leaseHoldGroup: the group a lane's interval holds (the driver's face), with the events' cycle id and keys. */
class LeaseHoldGroup implements LeaseHold {
  readonly #c: LeaseCycle;
  readonly #repos: readonly string[];
  readonly #renew: (signal: AbortSignal) => Promise<void>;
  readonly #release: () => void;

  constructor(c: LeaseCycle, repos: readonly string[], renew: (signal: AbortSignal) => Promise<void>, release: () => void) {
    this.#c = c;
    this.#repos = repos;
    this.#renew = renew;
    this.#release = release;
  }
  err(): Error | null {
    return this.#c.err;
  }
  /** the server cycle's non-secret id (the events' cycle_id) */
  cycle(): string {
    return this.#c.cycle;
  }
  /** the held lock keys and their queue facts, in the group's repository order */
  keys(): driver.LeaseKey[] {
    const out: driver.LeaseKey[] = [];
    for (const repo of this.#repos) {
      const h = this.#c.leases.get(repo);
      if (h === undefined) continue;
      const nl = h.key.indexOf('\n');
      out.push({ repo, branch: nl < 0 ? '' : h.key.slice(nl + 1), position: h.position, since: h.since, queuedMs: h.queuedMs });
    }
    return out;
  }
  check(signal: AbortSignal): Promise<void> {
    return this.#renew(signal);
  }
  release(): void {
    this.#release();
  }
}

/** Go newLeaseManager: the manager over one private journal path. */
export function newLeaseManager(hub: LeaseHub, journalPath: string, opts?: LeaseManagerOptions): LeaseManager {
  return new LeaseManager(hub, journalPath, opts);
}

/** Go newLeaseManagerIf: a manager only for a lease-capable hub (null hub = none bound). */
export function newLeaseManagerIf(hub: LeaseHub | null, journalPath: string): LeaseManager | null {
  return hub === null ? null : newLeaseManager(hub, journalPath);
}

/** The nil *leaseManager's face: every call refuses as Go's nil receiver does. */
const noLeases: Leases = Object.freeze({
  hold: async () => {
    throw new Error(noAihub);
  },
  holdRepo: async () => {
    throw new Error(noAihub);
  },
  check: async () => {
    throw new Error('this daemon has no aihub client for the landing lock');
  },
  release: () => {},
});

/**
 * The IntervalLeases port factory (Go: Config.IntervalLeases = d.leases, a possibly nil *leaseManager): the
 * manager, or — with none bound — a face whose every call refuses with Go's nil-receiver wording.
 */
export function intervalLeasesOf(m: LeaseManager | null): Leases {
  return m ?? noLeases;
}

/** Go leaseRepos: sorted, deduplicated, empty names dropped. */
export function leaseRepos(repos: readonly string[]): string[] {
  const out: string[] = [];
  for (const r of repos) if (r !== '' && !out.includes(r)) out.push(r);
  return out.sort(compareGo);
}

/** Go isLeaseGone: the server's "this request holds nothing" answer (LEASE_NOT_QUEUED, CORE-404, LEASE_LOST). */
export function isLeaseGone(err: unknown): boolean {
  const code = asPfError(err)?.code;
  return code === 'LEASE_NOT_QUEUED' || code === 'CORE-404' || code === 'LEASE_LOST';
}

const targetDoc = go.struct<{ target?: string }>('daemon.targetBranchDoc', () => [go.field('target', go.string)]);

/**
 * Go targetBranchOf: the ticket's landing target branch — its fixed target (runtime-state/target-branch.json), else
 * the default branch of its first task repo (origin/HEAD); rejects when neither answers (Q2: never guess).
 */
export async function targetBranchOf(capsuleDir: string): Promise<string> {
  try {
    const raw = await readFile(join(capsuleDir, 'runtime-state', 'target-branch.json'));
    try {
      const target = (decode(targetDoc, raw.toString('utf8')).target ?? '').trim();
      if (target !== '') return target;
    } catch {
      // unparsable: the repo's default branch answers
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new WrappedError("the ticket's target branch could not be read: ", err);
    }
  }
  try {
    const id = decode(Identity, (await readFile(join(capsuleDir, CapsuleJSON))).toString('utf8'));
    const names = Object.keys(id.repos ?? {}).sort(compareGo);
    if (names.length > 0) {
      const b = await defaultBranch(join(capsuleDir, 'repos', names[0]!)).catch(() => '');
      if (b !== '') return b;
    }
  } catch {
    // no capsule identity: no repo to ask
  }
  throw new Error('the ticket has no fixed target branch and no task repo whose default branch answers: the landing lock is not taken (Q2)');
}

/** Go defaultBranch: the clone's refs/remotes/origin/HEAD, "origin/" dropped. */
export async function defaultBranch(dir: string): Promise<string> {
  const r = await command(AbortSignal.timeout(60_000), null, dir, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD').run();
  if (r.err !== null) {
    throw new Error(`git symbolic-ref --short refs/remotes/origin/HEAD: ${r.err.message}: ${r.stderr.trim()}`, { cause: r.err });
  }
  let b = r.stdout.trim();
  if (b.startsWith('origin/')) b = b.slice('origin/'.length);
  if (b === '') throw new Error(`${dir} records no default branch`);
  return b;
}

/** Go leaseCycleID / leaseRequestID: non-secret identifiers (lc_ + 16 hex, lr_ + 32 hex). */
export function leaseCycleID(): string {
  return 'lc_' + randomBytes(8).toString('hex');
}
export function leaseRequestID(): string {
  return 'lr_' + randomBytes(16).toString('hex');
}
