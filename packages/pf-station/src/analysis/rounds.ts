// rounds.ts — the station's analysis rounds. A ticket has at most one analysis round at a time across every machine
// sharing the AIHub: the round is the ticket's lease of the AIHub's `analysis` kind (one holder, refused at once
// naming the holder, keyed by the ticket, 300 s on the server clock). A redo and a create-time analysis register the
// round before anything is dispatched or written, the station renews it while the ticket still has a request queued,
// a redo being prepared or an analysis task running here, and every ticket write of the round (the redo marker, the
// task's drafts) carries the round as the PATCH's lease_fence — so a round that lapsed or was taken over changes
// nothing. The module knows tickets and request ids only, never the queue, the task or a ticket status.
//
// The grant tokens live in memory only; the journal (<dataDir>/analysis-leases.json, 0600) keeps the request ids so a
// restarted station can release by request id the rounds it can no longer renew. A round whose renewal finds it lost
// is forgotten: the next write of its task is refused here, the ticket unchanged.
//
// Reach: station code only. The AIHub lease routes are signed machine routes and the fence rides the station's own
// client; a step or task agent holds neither key.

import { randomBytes } from 'node:crypto';
import { LeaseJournal, type AihubClient } from '@polyforge/pf-core/aihub';
import { type GoRawJSON } from '../../../kernel/src/index.ts';
import { ERROR_CODES } from '../../../contract/index.ts';
import { PfError, asPfError, errorText } from '@polyforge/kernel';

/** The AIHub lease kind of an analysis round. */
export const analysisLeaseKind = 'analysis';
/** The request-id journal under the Cell's data dir. */
export const analysisRoundsJournalFile = 'analysis-leases.json';
/** How often a held round is renewed: a fifth of the server's 300 s, so a slow or failed renewal or two is survived. */
export const analysisRoundRenewEveryMs = 60_000;

/**
 * The client face the rounds need, and the round's facts write: AIHub takes that write only from the lease's holder,
 * so it goes out on the same machine-signed client (pf-core AihubClient satisfies it; tests bind a fake).
 */
export type RoundHub = Pick<AihubClient, 'acquireLease' | 'renewLease' | 'releaseLease' | 'writeAnalysisFacts'>;

/** The PATCH lease_fence of one round. */
export interface RoundFence {
  kind: string;
  request_id: string;
  token: string;
}

interface Round {
  requestID: string;
  token: string;
}

/** A final refusal to register a round (held elsewhere, an AIHub without rounds, no permission): never retried. */
export class RoundRefused extends PfError {
  constructor(detail: string) {
    super(ERROR_CODES.ErrDaemonConflict, detail);
    this.name = 'RoundRefused';
  }
}

/** A create-time round's id (`ana_` + 16 hex; a redo round keeps its redo request id). */
export function newAnalysisRoundID(): string {
  return 'ana_' + randomBytes(8).toString('hex');
}

/** One refusal field of an AIHub error's extra ("" when absent). */
export function extraField(err: unknown, name: string): string {
  const raw: GoRawJSON | undefined = asPfError(err)?.extra;
  if (raw === undefined) return '';
  try {
    const v = (JSON.parse(raw.text) as Record<string, unknown>)[name];
    return typeof v === 'string' ? v : '';
  } catch {
    return '';
  }
}

/** Whether err is the AIHub's answer that a fenced write's round is no longer current. */
export function roundLost(err: unknown): boolean {
  return asPfError(err)?.code === ERROR_CODES.ErrCoreConflict && extraField(err, 'reason') === 'LEASE_LOST';
}

/** Whether err is the AIHub's own 4xx answer (a decision), not an unreachable or failing AIHub. */
function refusedByHub(err: unknown): boolean {
  const ae = asPfError(err);
  return ae !== null && ae.httpStatus >= 400 && ae.httpStatus < 500;
}

/** The refusal of a write whose round is not (or no longer) current. */
export function roundGoneError(wi: string): PfError {
  return new PfError(
    ERROR_CODES.ErrDaemonConflict,
    'the analysis round of ' + wi + ' is no longer current on this machine (it lapsed, was released or another machine took the ticket over): the write is refused and the ticket is unchanged',
  );
}

/** The station's analysis rounds of one Cell. */
export class AnalysisRounds {
  readonly #hub: RoundHub | null;
  readonly #journal: LeaseJournal;
  readonly #log: (line: string) => void;
  /** whether the station still needs wi's round (a queued request, a redo being prepared, a running task) */
  readonly #needed: (wi: string) => Promise<boolean>;
  readonly #renewEveryMs: number;
  readonly #rounds = new Map<string, Round>();
  /** request ids whose registration is under way: the sweep leaves their journal entries alone */
  readonly #registering = new Set<string>();
  #timer: NodeJS.Timeout | null = null;
  #ticking: Promise<void> | null = null;

  constructor(hub: RoundHub | null, journalPath: string, opts: { log: (line: string) => void; needed: (wi: string) => Promise<boolean>; renewEveryMs?: number | null }) {
    this.#hub = hub;
    this.#journal = new LeaseJournal(journalPath);
    this.#log = opts.log;
    this.#needed = opts.needed;
    this.#renewEveryMs = opts.renewEveryMs ?? analysisRoundRenewEveryMs;
  }

  /** Starts the renewal timer; the first tick releases what a previous run left in the journal. */
  start(): void {
    if (this.#timer !== null) return;
    this.#timer = setInterval(() => void this.tick(), this.#renewEveryMs);
    this.#timer.unref();
    void this.tick();
  }

  /** Stops the timer (shutdown): the rounds stay held until they lapse or the restart releases them. */
  async stop(): Promise<void> {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
    await this.#ticking;
  }

  /** Whether this station holds a round of wi. */
  has(wi: string): boolean {
    return this.#rounds.has(wi);
  }

  /** The request id of wi's round ("" = none). */
  requestID(wi: string): string {
    return this.#rounds.get(wi)?.requestID ?? '';
  }

  /** The lease_fence of wi's round (null = none held). */
  fence(wi: string): RoundFence | null {
    const r = this.#rounds.get(wi);
    return r === undefined ? null : { kind: analysisLeaseKind, request_id: r.requestID, token: r.token };
  }

  /**
   * Registers wi's round under requestID. Rejects DAEMON-409 when another round holds the ticket (naming its machine,
   * round and expiry) or the AIHub registers no analysis rounds; any other failure rejects with the cause and keeps
   * the journal entry, so a grant whose answer was lost is released later.
   */
  async register(wi: string, requestID: string): Promise<void> {
    if (this.#hub === null) {
      throw new RoundRefused('analysis round of ' + wi + ': this station has no machine-signed AIHub client — analysis rounds need one');
    }
    // a round of ours the station no longer uses (its task ended, its request was dropped) gives way first
    const stale = this.#rounds.get(wi);
    if (stale !== undefined && stale.requestID !== requestID) await this.release(wi, stale.requestID);
    if (this.#rounds.get(wi)?.requestID === requestID) return;
    this.#registering.add(requestID);
    try {
      await this.#journal.add({ request_id: requestID, kind: analysisLeaseKind, key: wi, work_item: wi });
      for (let attempt = 0; ; attempt++) {
        let g;
        try {
          g = await this.#hub.acquireLease(analysisLeaseKind, { request_id: requestID, work_item: wi });
        } catch (err) {
          // held by a round a previous run of this station left (its release still pending): release it, ask again
          const holder = extraField(err, 'request_id');
          if (attempt === 0 && extraField(err, 'reason') === 'LEASE_HELD' && (await this.#journaled(holder))) {
            await this.#hub.releaseLease(analysisLeaseKind, { key: wi, request_id: holder, work_item: wi }).catch(() => {});
            await this.#journal.remove(holder).catch(() => {});
            continue;
          }
          throw await this.#refusal(wi, requestID, err);
        }
        if ((g.token ?? '') !== '') {
          this.#rounds.set(wi, { requestID, token: g.token! });
          return;
        }
        // held without a token: an earlier grant of this request id whose answer was lost — release it, ask again
        if (attempt > 0) throw new PfError(ERROR_CODES.ErrDaemonConflict, 'analysis round of ' + wi + ': the AIHub answered no grant token twice');
        await this.#hub.releaseLease(analysisLeaseKind, { key: wi, request_id: requestID, work_item: wi });
      }
    } finally {
      this.#registering.delete(requestID);
    }
  }

  /** Whether rid is a journaled request id of this station that is no current round. */
  async #journaled(rid: string): Promise<boolean> {
    if (rid === '' || [...this.#rounds.values()].some((r) => r.requestID === rid)) return false;
    const entries = await this.#journal.entries().catch(() => []);
    return entries.some((e) => (e.request_id ?? '') === rid);
  }

  async #refusal(wi: string, requestID: string, err: unknown): Promise<Error> {
    const ae = asPfError(err);
    const reason = extraField(err, 'reason');
    if (ae !== null && ae.code === ERROR_CODES.ErrCoreConflict && reason === 'LEASE_HELD') {
      await this.#journal.remove(requestID).catch(() => {});
      return new RoundRefused(
        'analysis round ' + extraField(err, 'request_id') + ' of ' + wi + ' is held by machine ' + extraField(err, 'machine_id') +
          ' until ' + extraField(err, 'expires_at') + ' — another analysis of this ticket is queued or running; wait for it to finish (or for the round to lapse), then retry',
      );
    }
    if (ae !== null && (reason === 'LEASE_SESSION_NOT_HELD' || reason === 'LEASE_UNKNOWN_KIND')) {
      await this.#journal.remove(requestID).catch(() => {});
      return new RoundRefused(
        'the AIHub does not register analysis rounds (it predates them): upgrade the AIHub first — until then no analysis of ' + wi + ' can be scheduled',
      );
    }
    // a refusal is final; an unreachable AIHub may have granted it: the entry stays for the sweep
    if (refusedByHub(err)) {
      await this.#journal.remove(requestID).catch(() => {});
      return new RoundRefused('analysis round of ' + wi + ': the AIHub refused to register it: ' + errorText(err));
    }
    return new PfError(ERROR_CODES.ErrDaemonConflict, 'analysis round of ' + wi + ': the AIHub could not register it (retried later): ' + errorText(err));
  }

  /**
   * Releases wi's round (requestID non-empty: only that round). The round is forgotten at once; a failed release keeps
   * the journal entry for the next sweep.
   */
  async release(wi: string, requestID = ''): Promise<void> {
    const r = this.#rounds.get(wi);
    if (r === undefined || (requestID !== '' && r.requestID !== requestID)) return;
    this.#rounds.delete(wi);
    if (this.#hub === null) return;
    try {
      await this.#hub.releaseLease(analysisLeaseKind, { key: wi, request_id: r.requestID, work_item: wi, token: r.token });
      await this.#journal.remove(r.requestID);
    } catch (err) {
      this.#log(`daemon: analysis round ${r.requestID} of ${wi}: the release failed (retried later): ${errorText(err)}`);
    }
  }

  /** Forgets wi's round without asking the AIHub (the AIHub said it is lost); requestID narrows it. */
  forget(wi: string, requestID: string): void {
    if (this.#rounds.get(wi)?.requestID === requestID) this.#rounds.delete(wi);
  }

  /** One renewal pass: renew what the station still needs, release what it does not, sweep the journal. */
  tick(): Promise<void> {
    this.#ticking ??= this.#tick().finally(() => (this.#ticking = null));
    return this.#ticking;
  }

  async #tick(): Promise<void> {
    if (this.#hub === null) return;
    for (const [wi, r] of [...this.#rounds]) {
      let needed = true;
      try {
        needed = await this.#needed(wi);
      } catch {
        needed = true;
      }
      if (this.#rounds.get(wi) !== r) continue;
      if (!needed) {
        await this.release(wi, r.requestID);
        continue;
      }
      try {
        await this.#hub.renewLease(analysisLeaseKind, { key: wi, request_id: r.requestID, work_item: wi, token: r.token });
      } catch (err) {
        if (refusedByHub(err)) {
          this.forget(wi, r.requestID);
          await this.#journal.remove(r.requestID).catch(() => {});
          this.#log(`daemon: analysis round ${r.requestID} of ${wi} is lost (${errorText(err)}): its later writes are refused`);
        } else {
          this.#log(`daemon: analysis round ${r.requestID} of ${wi}: the renewal failed (retried): ${errorText(err)}`);
        }
      }
    }
    await this.#sweep();
  }

  /** Releases by request id the journaled rounds this station holds no token of (a previous run's). */
  async #sweep(): Promise<void> {
    let entries;
    try {
      entries = await this.#journal.entries();
    } catch (err) {
      this.#log(`daemon: ${analysisRoundsJournalFile}: ${errorText(err)}`);
      return;
    }
    const held = new Set([...this.#rounds.values()].map((r) => r.requestID));
    for (const e of entries) {
      const rid = e.request_id ?? '';
      const wi = e.work_item ?? '';
      if (rid === '' || held.has(rid) || this.#registering.has(rid)) continue;
      try {
        await this.#hub!.releaseLease(analysisLeaseKind, { key: wi, request_id: rid, work_item: wi });
      } catch (err) {
        if (!refusedByHub(err)) continue; // unreachable or failing: the next tick tries again
      }
      await this.#journal.remove(rid).catch(() => {});
    }
  }
}
