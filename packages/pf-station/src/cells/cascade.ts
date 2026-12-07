// cascade.ts — the Cell's dependency cascade: every minute it lists its projects' ready work items and moves to
// needs_owner each one whose dependency blocker failed or was canceled (it can never finish), with a comment naming
// the three ways on. The move is a compare-and-set from ready, so every host may patrol at once: a host that lost the
// race gets a conflict and moves on. A parked blocker moves nothing — that is a derived flag, never a state.
//
// The Cell's setInterval is the patrol's only trigger until the schedules contract lands; the patrol then becomes a
// built-in schedule calling look(), and that timer goes.

import { ERROR_CODES } from '@polyforge/pf-core/contract';
import { asPfError, errorText } from '@polyforge/pf-core/errors';
import { cascadeComment, cascadeMoves, TriggerPredecessor, type CascadeMove, type WaitingEntry } from '@polyforge/pf-core/workflow';

/** How often the Cell looks. */
export const CascadeLookEveryMs = 60_000;
/** One page of a project's ready list. */
const pageLimit = 200;

/** The AIHub calls a look makes (the Cell's own client; pf-core AihubClient satisfies it). */
export interface CascadeHub {
  listWorkItemSummariesRaw(f: { project?: string; status?: string; limit?: number; after?: string }): Promise<Buffer | null>;
  do(method: string, path: string, body?: unknown): Promise<unknown>;
}

interface SummaryRow {
  id: string;
  slug: string;
  status: string;
  updated_at?: string;
  waiting_for?: WaitingEntry[] | null;
}

export class CascadePatrol {
  readonly #hub: CascadeHub;
  readonly #projects: () => string[];
  readonly #log: (line: string) => void;
  #looking = false;
  #failures = 0;

  constructor(hub: CascadeHub, projects: () => string[], log: (line: string) => void) {
    this.#hub = hub;
    this.#projects = projects;
    this.#log = log;
  }

  /** One look over every project; a look still running makes it a no-op. Answers the moves made. Never rejects. */
  async look(): Promise<CascadeMove[]> {
    if (this.#looking) return [];
    this.#looking = true;
    const made: CascadeMove[] = [];
    try {
      for (const project of this.#projects()) made.push(...(await this.#lookProject(project)));
      if (this.#failures > 0) this.#log(`daemon: cascade patrol recovered after ${this.#failures} failed looks`);
      this.#failures = 0;
    } catch (err) {
      if (this.#failures++ === 0) this.#log(`daemon: cascade patrol: look failed (${errorText(err)}); retrying every minute`);
    } finally {
      this.#looking = false;
    }
    return made;
  }

  async #lookProject(project: string): Promise<CascadeMove[]> {
    const rows: SummaryRow[] = [];
    let after = '';
    for (;;) {
      // TODO(#346): ready is a state of the new table; until it lands the list answers nothing to move.
      const raw = await this.#hub.listWorkItemSummariesRaw({ project, status: 'ready', limit: pageLimit, ...(after !== '' ? { after } : {}) });
      const page = JSON.parse(raw === null ? '{}' : raw.toString('utf8')) as { items?: SummaryRow[] | null; next_cursor?: string };
      rows.push(...(page.items ?? []));
      after = page.next_cursor ?? '';
      if (after === '') break;
    }
    const made: CascadeMove[] = [];
    for (const m of cascadeMoves(rows)) {
      try {
        // TODO(#346): the transition endpoint lands with the new states.
        await this.#hub.do('POST', '/api/v1/work-items/' + m.id + '/transition', { from: 'ready', to: 'needs_owner', note: TriggerPredecessor });
      } catch (err) {
        if (asPfError(err)?.code !== ERROR_CODES.ErrCoreConflict) this.#log(`daemon: cascade of ${m.slug}: ${errorText(err)}`);
        continue;
      }
      made.push(m);
      this.#log(`daemon: cascade: ${m.slug} → needs_owner (blocker ${m.blockers.map((b) => b.slug).join(', ')} will not finish)`);
      try {
        await this.#hub.do('POST', '/api/v1/work-items/' + m.id + '/comments', { body: cascadeComment(m) });
      } catch (err) {
        this.#log(`daemon: cascade of ${m.slug}: the comment failed: ${errorText(err)}`);
      }
    }
    return made;
  }
}
