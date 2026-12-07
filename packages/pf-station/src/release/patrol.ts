// patrol.ts — the Cell's two release schedules. release-ticket files the version ticket of every milestone an open
// work item names, in a project one of whose repos carries the release procedure (.polyforge/release.sh in its clone
// under the workspace's .repo/); release-gate judges every version ticket still in preparation and records the answer
// (@polyforge/pf-core/release). Both run on every host of the project: the version ticket is filed under one
// idempotency key per milestone, and every gate write is guarded by what it read, so hosts at once change a ticket
// once. Neither reaches a step agent: they run in the station with its own client.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { AihubClient } from '@polyforge/pf-core/aihub';
import { errorText } from '@polyforge/pf-core/errors';
import { ReposDir } from '@polyforge/pf-core/layout';
import { checkVersionTicket, fileMissingVersionTickets, preparingVersionTickets, recordGateAnswer, type ReleaseHub } from '@polyforge/pf-core/release';

export const BuiltinReleaseGate = 'release-gate';
export const BuiltinReleaseTicket = 'release-ticket';

/** What the patrol reads of the Cell. */
export interface ReleasePatrolDeps {
  hub: ReleaseHub & Pick<AihubClient, 'doRaw'>;
  projects: () => string[];
  workspaceFor: (project: string) => string;
  log: (line: string) => void;
  now: () => number;
}

export class ReleasePatrol {
  readonly #d: ReleasePatrolDeps;
  readonly #said = new Set<string>();

  constructor(d: ReleasePatrolDeps) {
    this.#d = d;
  }

  #once(key: string, line: string): void {
    if (this.#said.has(key)) return;
    this.#said.add(key);
    this.#d.log(line);
  }

  /** Whether a repo of the project carries the release procedure in its local clone; false when unknown. */
  async releases(project: string): Promise<boolean> {
    let ws: string;
    try {
      ws = this.#d.workspaceFor(project);
    } catch {
      return false;
    }
    const raw = await this.#d.hub.doRaw('GET', '/api/v1/projects/' + encodeURIComponent(project));
    const repos = (JSON.parse((raw ?? Buffer.from('{}')).toString('utf8')) as { repos?: { name?: string }[] | null }).repos ?? [];
    return repos.some((r) => typeof r.name === 'string' && r.name !== '' && existsSync(join(ws, ReposDir, r.name, '.polyforge', 'release.sh')));
  }

  /** release-ticket: one look over the Cell's projects. Never rejects. */
  async file(): Promise<void> {
    for (const project of this.#d.projects()) {
      try {
        if (!(await this.releases(project))) continue;
        const filed = await fileMissingVersionTickets(this.#d.hub, project);
        for (const m of filed) this.#d.log(`daemon: release: filed the version ticket of milestone ${m} in project ${project}`);
      } catch (err) {
        this.#once(`file:${project}:${errorText(err)}`, `daemon: release: filing version tickets in project ${project}: ${errorText(err)}`);
      }
    }
  }

  /** release-gate: one look over the Cell's projects' version tickets in preparation. Never rejects. */
  async gate(): Promise<void> {
    for (const project of this.#d.projects()) {
      let tickets;
      try {
        tickets = await preparingVersionTickets(this.#d.hub, project);
      } catch (err) {
        this.#once(`list:${project}:${errorText(err)}`, `daemon: release: listing project ${project}'s version tickets: ${errorText(err)}`);
        continue;
      }
      for (const t of tickets) {
        try {
          const now = this.#d.now();
          const c = await checkVersionTicket(this.#d.hub, t.id, now);
          const w = await recordGateAnswer(this.#d.hub, c, new Date(now).toISOString().replace(/\.\d{3}Z$/, 'Z'), true);
          if (w.moved !== '') this.#d.log(`daemon: release: ${t.slug} → ${w.moved} (the release gate's items 1–5 ${c.result.pass ? 'pass' : 'no longer pass'})`);
          if (w.frozen) this.#d.log(`daemon: release: ${t.slug}: milestone ${c.plan?.milestone} frozen`);
          for (const p of w.problems) this.#once(`w:${p}`, `daemon: release: ${p}`);
        } catch (err) {
          this.#once(`gate:${t.id}:${errorText(err)}`, `daemon: release: judging ${t.slug}: ${errorText(err)}`);
        }
      }
    }
  }
}
