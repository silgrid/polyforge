// sessionclaim.ts — the session claims: a work item someone works by hand in a session on this host, taken to
// running through the same AIHub claim a lane run takes (ready only), held here without a capsule or a driver, and
// closed by `pf wrap` through wrapping to done. The record keeps the session secret, so its file is 0600, as the
// runtime's state is; it is written before every hub call whose answer may be lost, and a start finishes what a crash
// left half done (a claim whose answer was lost is verified; a wrap past wrapping is carried to done).
//
// Every operation on one work item is one turn of its own queue; the table is read and written with no await in
// between.
//
// Reach: the user face only (the job routes); a step or task token is refused before any handler (DAEMON-403).

import { randomBytes, createHash } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AihubClient } from '@polyforge/pf-core/aihub';
import { ERROR_CODES, GoRawJSON, go, marshal, runnotes, wistatus, type api } from '@polyforge/pf-core/contract';
import { at as crashAt } from '@polyforge/pf-core/crashpoint';
import { asPfError, errorText, PfError } from '@polyforge/pf-core/errors';
import { gostd } from '@polyforge/pf-core';
import { SessionStepID } from '@polyforge/pf-core/workflow';
import { markOpenNotes } from '@polyforge/pf-engine/runtime/core';

export const SessionClaimsFile = 'session-claims.json';

/** The current step a session claim shows at the hub (no lane may name a step so). */
export const SessionStep = SessionStepID;

export const ClaimClaiming = 'claiming';
export const ClaimHeld = 'held';
export const ClaimPaused = 'paused';
export const ClaimWrapping = 'wrapping';

export interface SessionClaim {
  work_item_id: string;
  slug: string;
  project: string;
  /** the secret: never answered on any route */
  session_id: string;
  state: string;
  claimed_at: string;
}

/** What a route may show of a claim. */
export function publicClaim(c: SessionClaim): Omit<SessionClaim, 'session_id'> {
  const { session_id: _secret, ...rest } = c;
  return rest;
}

export type SessionHub = Pick<
  AihubClient,
  'getWorkItem' | 'transitionWorkItem' | 'patchWorkItem' | 'sessionClaim' | 'sessionAttach' | 'sessionEnd' | 'sessionVerify' | 'writeAttrs' | 'addNote' | 'workItemNotes' | 'markNote'
>;

export interface SessionClaimsOpts {
  dataDir: string;
  hub: SessionHub;
  machineID(): string;
  log(line: string): void;
  now?(): Date;
}

/** The hub's own refusal (an answer below 500): nothing was committed. */
function refused(err: unknown): boolean {
  const pe = asPfError(err);
  return pe !== null && pe.httpStatus < 500;
}

function stamp(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export class SessionClaims {
  readonly #o: SessionClaimsOpts;
  readonly #path: string;
  readonly #recs = new Map<string, SessionClaim>();
  readonly #turns = new Map<string, Promise<unknown>>();
  /** work items a claim is being made for: the auto-pull leaves them alone */
  readonly #taking = new Set<string>();

  constructor(o: SessionClaimsOpts) {
    this.#o = o;
    this.#path = join(o.dataDir, SessionClaimsFile);
  }

  #now(): Date {
    return this.#o.now?.() ?? new Date();
  }

  /** One turn of wi's queue: the turns of one work item run one at a time. */
  #turn<T>(wi: string, f: () => Promise<T>): Promise<T> {
    const prev = this.#turns.get(wi) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(f);
    this.#turns.set(wi, next);
    void next.catch(() => {}).finally(() => {
      if (this.#turns.get(wi) === next) this.#turns.delete(wi);
    });
    return next;
  }

  async #save(): Promise<void> {
    const body = JSON.stringify({ version: 1, claims: [...this.#recs.values()] }, null, 2) + '\n';
    const tmp = this.#path + '.tmp';
    await writeFile(tmp, body, { mode: 0o600 });
    await rename(tmp, this.#path);
  }

  /** load: the claims the last run left (none without the file; an unreadable one is set aside and said). */
  async load(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.#path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.#o.log(`daemon: ${SessionClaimsFile} unreadable: ${errorText(err)}`);
      return;
    }
    let doc: { version?: unknown; claims?: SessionClaim[] };
    try {
      doc = JSON.parse(raw) as typeof doc;
      if (doc.version !== 1 || !Array.isArray(doc.claims)) throw new Error(`not a version 1 claim list`);
    } catch (err) {
      await rename(this.#path, this.#path + '.corrupt').catch(() => {});
      this.#o.log(`daemon: ${SessionClaimsFile} set aside as .corrupt (${errorText(err)}): its session claims stay held at AIHub until a maintainer ends them`);
      return;
    }
    for (const c of doc.claims) if (typeof c.work_item_id === 'string' && typeof c.session_id === 'string') this.#recs.set(c.work_item_id, c);
  }

  /** reconcile: what a crash left half done — a claim whose answer was lost, a wrap past wrapping, a claim ended elsewhere. */
  async reconcile(): Promise<void> {
    for (const wi of [...this.#recs.keys()]) {
      await this.#turn(wi, async () => {
        const c = this.#recs.get(wi);
        if (c === undefined) return;
        let matches: boolean;
        try {
          matches = (await this.#o.hub.sessionVerify(wi, c.session_id)).matches;
        } catch (err) {
          this.#o.log(`daemon: session claim ${c.slug || wi}: not checked at AIHub (kept; checked again at the next start): ${errorText(err)}`);
          return;
        }
        if (!matches) {
          this.#recs.delete(wi);
          await this.#save();
          this.#o.log(`daemon: session claim ${c.slug || wi}: AIHub no longer holds it for this host (ended, canceled or never made) — dropped`);
          return;
        }
        if (c.state === ClaimClaiming) {
          c.state = ClaimHeld;
          await this.#save();
          this.#mark(c);
        } else if (c.state === ClaimWrapping) {
          await this.#finishWrap(c);
        }
      }).catch((err) => this.#o.log(`daemon: session claim ${wi}: ${errorText(err)}`));
    }
  }

  holds(wi: string): boolean {
    return this.#recs.has(wi);
  }

  /** taking: a claim is under way or held for wi (the auto-pull skips it). */
  taking(wi: string): boolean {
    return this.#taking.has(wi) || this.#recs.has(wi);
  }

  list(): SessionClaim[] {
    return [...this.#recs.values()];
  }

  #mark(c: SessionClaim): void {
    const value = { step: SessionStep, since: stamp(this.#now()), machine: this.#o.machineID() };
    void this.#o.hub.writeAttrs(c.work_item_id, { key: wistatus.CurrentStepKey, value: new GoRawJSON(marshal(go.any, value)) } as api.AttrsWriteRequest)
      .catch((err: unknown) => this.#o.log(`daemon: session claim ${c.slug || c.work_item_id}: the current step was not marked at the hub (best effort): ${errorText(err)}`));
  }

  /**
   * claim: wi taken to running for a session. A work item still in preparation is first moved to ready, as `pf
   * submit` does — with approve, as a maintainer's approval; the claim is the hub's (ready and on a lane only).
   * Answers the claim (already held: the same).
   */
  async claim(spelled: string, approve = false): Promise<SessionClaim> {
    const wi = await this.#o.hub.getWorkItem(spelled);
    const id = wi.id;
    return this.#turn(id, async () => {
      const held = this.#recs.get(id);
      if (held !== undefined && held.state === ClaimHeld) return held;
      if (held !== undefined) {
        throw new PfError(ERROR_CODES.ErrDaemonConflict, `${held.slug || id} is already a session claim of this host (${held.state})`);
      }
      this.#taking.add(id);
      try {
        const cur = await this.#o.hub.getWorkItem(id);
        const from = cur.status ?? '';
        if (from === wistatus.StatusDraft || from === wistatus.StatusNeedsOwner) {
          const move = { from, to: wistatus.StatusReady, note: 'pf submit --session' };
          if (approve) await this.#o.hub.patchWorkItem(id, { transition: { ...move, approve: true } });
          else await this.#o.hub.transitionWorkItem(id, move);
        }
        const c: SessionClaim = {
          work_item_id: id, slug: cur.slug ?? '', project: cur.project ?? '', session_id: randomBytes(32).toString('hex'),
          state: ClaimClaiming, claimed_at: stamp(this.#now()),
        };
        this.#recs.set(id, c);
        await this.#save();
        try {
          await this.#o.hub.sessionClaim({ work_item_id: id, session_id: c.session_id, machine_id: this.#o.machineID() });
        } catch (err) {
          if (refused(err)) {
            this.#recs.delete(id);
            await this.#save();
            throw err;
          }
          throw new PfError(
            ERROR_CODES.ErrDaemonHubUnavailable,
            `${c.slug || id}: the claim's answer was lost (${errorText(err)}); this host checks it at AIHub at its next start, or run the same pf submit --session again`,
          );
        }
        crashAt('session.claimed');
        c.state = ClaimHeld;
        await this.#save();
        this.#mark(c);
        return c;
      } finally {
        this.#taking.delete(id);
      }
    });
  }

  #need(wi: string): SessionClaim {
    const c = this.#recs.get(wi);
    if (c === undefined) throw new PfError(ERROR_CODES.ErrDaemonNotFound, `${wi} is no session claim of this host`);
    return c;
  }

  /** A hub refusal of the session itself: the claim ended elsewhere (force-ended, or a stale record) — dropped. */
  async #endedElsewhere(c: SessionClaim, err: unknown): Promise<never> {
    let matches = true;
    try {
      matches = (await this.#o.hub.sessionVerify(c.work_item_id, c.session_id)).matches;
    } catch {
      matches = true;
    }
    if (!matches) {
      this.#recs.delete(c.work_item_id);
      await this.#save();
      throw new PfError(
        ERROR_CODES.ErrDaemonConflict,
        `${c.slug || c.work_item_id}: AIHub no longer holds this session claim (a maintainer ended it, or another host holds the work item now); this host dropped it — see pf watch ${c.slug || c.work_item_id} --once`,
      );
    }
    throw err;
  }

  async #finishWrap(c: SessionClaim): Promise<void> {
    try {
      await this.#o.hub.sessionEnd(c.work_item_id, { session_id: c.session_id, status: wistatus.StatusWrapping } as api.SessionEndRequest);
    } catch (err) {
      if (refused(err)) await this.#endedElsewhere(c, err);
      throw err;
    }
    crashAt('session.wrapping');
    // the wrap's marks need the session: made in wrapping, before done ends it
    await markOpenNotes(this.#o.hub, c.work_item_id);
    try {
      await this.#o.hub.sessionEnd(c.work_item_id, { session_id: c.session_id, status: wistatus.StatusDone } as api.SessionEndRequest);
    } catch (err) {
      if (refused(err)) await this.#endedElsewhere(c, err);
      throw err;
    }
    this.#recs.delete(c.work_item_id);
    await this.#save();
  }

  /** wrap: the session claim closed — wrapping, the run notes' marks, done. Repeating it after a crash finishes it. */
  wrap(wi: string): Promise<SessionClaim> {
    return this.#turn(wi, async () => {
      const c = this.#need(wi);
      if (c.state === ClaimPaused) {
        throw new PfError(ERROR_CODES.ErrDaemonConflict, `${c.slug || wi} is paused: resume it first (pf answer ${c.slug || wi}), then wrap it`);
      }
      if (c.state === ClaimClaiming) {
        throw new PfError(ERROR_CODES.ErrDaemonConflict, `${c.slug || wi}: its claim's answer was lost and is not confirmed yet; run pf submit --session ${c.slug || wi} again first`);
      }
      c.state = ClaimWrapping;
      await this.#save();
      await this.#finishWrap(c);
      return c;
    });
  }

  /** pause: the session kept at the hub, the work item paused by its operator (clean_pause). */
  pause(wi: string): Promise<SessionClaim> {
    return this.#turn(wi, async () => {
      const c = this.#need(wi);
      if (c.state === ClaimPaused) return c;
      if (c.state !== ClaimHeld) throw new PfError(ERROR_CODES.ErrDaemonConflict, `${c.slug || wi} is ${c.state}: only a held session claim pauses`);
      try {
        await this.#o.hub.sessionEnd(wi, { session_id: c.session_id, status: wistatus.StatusPaused, clean_pause: true } as api.SessionEndRequest);
      } catch (err) {
        if (refused(err)) await this.#endedElsewhere(c, err);
        throw err;
      }
      c.state = ClaimPaused;
      await this.#save();
      return c;
    });
  }

  /** resume: the paused session attached again, the work item running. */
  resume(wi: string): Promise<SessionClaim> {
    return this.#turn(wi, async () => {
      const c = this.#need(wi);
      if (c.state === ClaimHeld) return c;
      if (c.state !== ClaimPaused) throw new PfError(ERROR_CODES.ErrDaemonConflict, `${c.slug || wi} is ${c.state}: only a paused session claim resumes`);
      try {
        await this.#o.hub.sessionAttach(wi, { work_item_id: wi, session_id: c.session_id, machine_id: this.#o.machineID() });
      } catch (err) {
        if (refused(err)) await this.#endedElsewhere(c, err);
        throw err;
      }
      c.state = ClaimHeld;
      await this.#save();
      this.#mark(c);
      return c;
    });
  }

  /**
   * note: a run note of a session claim, through the same AIHub route a step's note takes (the hub checks this
   * host holds the session). The time is this host's; the note is the session's own (step "session", round 0).
   */
  note(wi: string, a: { kind: string; title: string; body: string; evidence: string }): Promise<api.RunNote> {
    return this.#turn(wi, async () => {
      const c = this.#need(wi);
      const kind = runnotes.kindOf(a.kind);
      if (kind === null) {
        throw new PfError(ERROR_CODES.ErrDaemonBadInput, `note: --kind ${gostd.goQuote(a.kind)} is none of ${runnotes.KINDS.join(', ')} (or ${Object.keys(runnotes.KIND_ALIASES).join('、')})`);
      }
      const title = gostd.trimSpace(a.title);
      if (title === '' || /[\r\n]/.test(title)) throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'note: --title is one non-empty line');
      const text = { kind, title, body: a.body, evidence: a.evidence };
      const dedup = createHash('sha256').update(JSON.stringify([c.work_item_id, c.session_id.slice(0, 16), text.kind, text.title, text.body, text.evidence])).digest('hex');
      return this.#o.hub.addNote(c.work_item_id, { ...text, step: SessionStep, round: 0, spawn: 0, noted_at: stamp(this.#now()), dedup } as api.RunNoteAdd);
    });
  }

  /** notes: the session claim's run notes. */
  notes(wi: string): Promise<api.RunNotesList> {
    return this.#turn(wi, async () => this.#o.hub.workItemNotes(this.#need(wi).work_item_id));
  }
}
