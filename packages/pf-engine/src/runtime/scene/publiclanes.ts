// publiclanes.ts — one Cell's view of the AIHub workflow registry (polyforge#286 dev.31 REG-HOST; design
// inv/dev31/workflow-design.md §5.3; docs/reference/workflow-contract.md, "Pinned lanes"): the public workflow
// versions each project installed (the lane set's third source) and the pinned versions a claim runs, both read
// from the Host's lane cache (pf-core lanecache.ts) and fetched into it by content hash with the Cell's own AIHub
// credential. A step never reaches any of this: the reads are the daemon's, as the claim's are.
//
// The installs a synchronous reader sees (known) are the last ones read; a read older than installsTTLMs starts a
// refresh in the background. A bind (the station's create and re-bind proxy) and a claim of a work item with no pin
// read them fresh. An AIHub without the registry (registryAbsent) has no installs.

import type { api } from '@polyforge/pf-core/contract';
import { registryAbsent } from '@polyforge/pf-core/aihub';
import { asPfError, errorText } from '@polyforge/pf-core/errors';
import {
  SourcePublic, installedLanes, laneDirHash, relaxationKey, unconfirmedRelaxations, type InstalledLane, type Lane, type LaneCache,
  type RelaxedKey,
} from '@polyforge/pf-core/workflow';
import { summarizeLane } from '@polyforge/harness/access';
import { existsSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import { ExecutionJSON, WorkflowStatusCompleted, WorkflowStatusFailedGate } from '@polyforge/pf-core/capsule';

/** How long a project's installs serve the synchronous readers before a background refresh. */
export const installsTTLMs = 60_000;

/** A lane not found by name reads the installs again at most this often (a lane missing for good costs one read per window). */
export const recentMs = 10_000;

/** The registry routes a Cell reads (AihubClient satisfies it). */
export interface PublicLanesHub {
  projectWorkflows(project: string): Promise<api.WorkflowInstallsList>;
  workflowArchive(contentHash: string): Promise<Uint8Array>;
}

export interface PublicLanesOptions {
  hub: PublicLanesHub;
  cache: LaneCache;
  /** the Host data dir: this host's relaxation confirmations live there */
  dataDir: string;
  /** the content hashes the host's unfinished capsules pin, every Cell's (never evicted; read only when evicting) */
  keep?: () => Iterable<string> | Promise<Iterable<string>>;
  now?: () => number;
  log?: (line: string) => void;
}

/**
 * looserKeys: the access keys a lane's steps loosen past the built-in default (harness/access summarizeLane; today
 * only network open). A lane whose steps declare no access has none.
 */
export function looserKeys(lane: Pick<Lane, 'steps'>): RelaxedKey[] {
  return summarizeLane(lane.steps.map((s) => ({ id: s.id, access: s.access }))).looser.map((k) => ({ step: k.step, key: k.key, value: k.value }));
}

/**
 * PinUnreadable: AIHub answered "not found" for a pinned public version's archive with this Cell's credential — a
 * project workflow of a project this credential cannot read, or a store that lacks it. A claim of such a work item
 * ends it blocked with the reason (not a refusal that leaves it queued: no retry on this host reads it).
 */
export class PinUnreadable extends Error {
  readonly pin: { name: string; version?: number; hash?: string };
  constructor(pin: { name: string; version?: number; hash?: string }, cause: unknown) {
    super(
      `the public workflow ${pin.name}@v${pin.version ?? 0} (${pin.hash ?? ''}) is not readable with this machine's AIHub credential ` +
        `(AIHub answered ${errorText(cause)}): a project workflow reads only for its project's members and the machines claiming its work items`,
      { cause },
    );
    this.name = 'PinUnreadable';
    this.pin = pin;
  }
}

/** notFound: AIHub's own not-found answer (a JSON CORE-404, or the plain 404 of a store without the route). */
function notFound(err: unknown): boolean {
  const ae = asPfError(err);
  return ae !== null && (ae.code === 'CORE-404' || ae.code === 'HTTP-404');
}

/** The fields of a capsule's completion marker the cache keep reads (materialize.ts writes it). */
interface MarkerFields {
  bundle_name?: string;
  source?: string;
}

/**
 * capsulePins: the content hashes of the public lane snapshots in the capsules under roots (each `<workspace>/capsules`)
 * whose workflow has not ended (execution.json's workflow_status is not completed or failed_gate) — a blocked work
 * item's capsule, sealed and out of the runtime's table, included.
 */
export async function capsulePins(roots: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const root of roots) {
    let names: string[];
    try {
      names = await fsp.readdir(root);
    } catch {
      continue;
    }
    for (const n of names) {
      const cap = join(root, n);
      let m: MarkerFields;
      try {
        m = JSON.parse(await fsp.readFile(join(cap, 'sync', 'materialized.json'), 'utf8')) as MarkerFields;
      } catch {
        continue;
      }
      if (m.source !== SourcePublic || !m.bundle_name) continue;
      try {
        const ex = JSON.parse(await fsp.readFile(join(cap, ExecutionJSON), 'utf8')) as { workflow_status?: string };
        if (ex.workflow_status === WorkflowStatusCompleted || ex.workflow_status === WorkflowStatusFailedGate) continue;
      } catch {
        // no execution record yet: the claim is under way — kept
      }
      try {
        out.push(laneDirHash(join(cap, 'workflows', m.bundle_name)));
      } catch {
        // no readable snapshot: nothing to keep
      }
    }
  }
  return out;
}

/**
 * cellPins: one Cell's share of the host's keep set — the public pins of the jobs in its runtime table (a restored
 * job, which carries no claim answer, by its capsule snapshot) and capsulePins over its workspaces' capsules.
 */
export async function cellPins(jobs: Iterable<{ item: api.WorkItem | null; capsuleDir: string; bundleName: string }>, capsuleRoots: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const j of jobs) {
    const pin = j.item?.lane_pin ?? null;
    if (pin?.source === SourcePublic && pin.hash) {
      out.push(pin.hash);
      continue;
    }
    if (j.capsuleDir === '' || j.bundleName === '') continue;
    try {
      out.push(laneDirHash(join(j.capsuleDir, 'workflows', j.bundleName)));
    } catch {
      // no snapshot: nothing to keep
    }
  }
  out.push(...(await capsulePins(capsuleRoots)));
  return out;
}

/** hostPins: the host's keep set — every serving Cell's share (one Cell's failure keeps the others'). */
export async function hostPins(cells: readonly (() => Promise<string[]>)[]): Promise<string[]> {
  const parts = await Promise.all(cells.map((c) => c().catch(() => [] as string[])));
  return parts.flat();
}

/** One Cell's installs and pinned-version fetches. */
export class PublicLanes {
  readonly #o: PublicLanesOptions;
  readonly #known = new Map<string, { lanes: InstalledLane[]; atMs: number; registry: boolean }>();
  readonly #refreshing = new Map<string, Promise<{ lanes: InstalledLane[]; registry: boolean }>>();

  constructor(o: PublicLanesOptions) {
    this.#o = o;
  }

  get cache(): LaneCache {
    return this.#o.cache;
  }

  #now(): number {
    return this.#o.now?.() ?? Date.now();
  }

  /** known: project's installs as last read (none before the first read); a stale read refreshes in the background. */
  known(project: string): InstalledLane[] {
    const k = this.#known.get(project);
    if (k === undefined || this.#now() - k.atMs > installsTTLMs) {
      this.refresh(project).catch((err: unknown) => this.#o.log?.(`daemon: the public workflows of project ${JSON.stringify(project)} were not read: ${errorText(err)}`));
    }
    return k?.lanes ?? [];
  }

  /**
   * refresh: project's installs read from AIHub now, each installed version fetched into the cache (one that fails
   * is listed all the same: its lane does not load, so a claim on it is refused with the reason). Rejects a failed
   * read; an AIHub without the registry has none.
   */
  async refresh(project: string): Promise<InstalledLane[]> {
    return (await this.fresh(project)).lanes;
  }

  /** recent: project's installs, read again unless the last read is younger than minAgeMs (a lane not found by name). */
  async recent(project: string, minAgeMs = recentMs): Promise<InstalledLane[]> {
    const k = this.#known.get(project);
    if (k !== undefined && this.#now() - k.atMs < minAgeMs) return k.lanes;
    return this.refresh(project);
  }

  /**
   * fresh: refresh's read, and whether AIHub has the registry at all — an AIHub without it (or with a store that
   * lacks its tables) refuses a re-bind naming a lane_pin, so a bind pins only over a present registry.
   */
  fresh(project: string): Promise<{ lanes: InstalledLane[]; registry: boolean }> {
    let p = this.#refreshing.get(project);
    if (p === undefined) {
      p = this.#read(project).finally(() => this.#refreshing.delete(project));
      this.#refreshing.set(project, p);
    }
    return p;
  }

  async #read(project: string): Promise<{ lanes: InstalledLane[]; registry: boolean }> {
    let rows: api.WorkflowInstall[];
    let registry = true;
    try {
      rows = (await this.#o.hub.projectWorkflows(project)).installs ?? [];
    } catch (err) {
      if (registryAbsent(err)) {
        rows = [];
        registry = false;
      } else if (asPfError(err)?.code === 'CORE-404') {
        rows = []; // a project this credential does not read: it installs nothing it could run
      } else {
        // a failed read is remembered too: the synchronous readers ask again after installsTTLMs, not on every call
        const prev = this.#known.get(project);
        this.#known.set(project, { lanes: prev?.lanes ?? [], atMs: this.#now(), registry: prev?.registry ?? true });
        throw err;
      }
    }
    const lanes = installedLanes(rows, this.#o.cache.root);
    for (const l of lanes) {
      try {
        await this.fetch(l.name, l.hash);
      } catch (err) {
        this.#o.log?.(`daemon: the public workflow ${l.name}@v${l.version} of project ${JSON.stringify(project)} was not fetched: ${errorText(err)}`);
      }
    }
    this.#known.set(project, { lanes, atMs: this.#now(), registry });
    return { lanes, registry };
  }

  /**
   * cachedDir: the lane directory of a public version when the cache holds it; null otherwise, a fetch started in the
   * background (a synchronous reader — the drain, the analysis queue — reads it on its next turn).
   */
  cachedDir(name: string, hash: string): string | null {
    let dir: string;
    try {
      dir = this.#o.cache.dir(hash, name);
    } catch {
      return null;
    }
    if (existsSync(join(dir, 'workflow.yaml'))) return dir;
    this.fetch(name, hash).catch((err: unknown) => this.#o.log?.(`daemon: the public workflow ${name} (${hash}) was not fetched: ${errorText(err)}`));
    return null;
  }

  /**
   * fetch: the lane directory of the public version hash of lane name — the cache's, else fetched from AIHub by hash
   * with this Cell's credential; AIHub's not-found answer rejects PinUnreadable (version names it in the reason).
   */
  async fetch(name: string, hash: string, version?: number): Promise<string> {
    try {
      return await this.#o.cache.ensure(hash, name, (h) => this.#o.hub.workflowArchive(h), this.#o.keep ?? []);
    } catch (err) {
      if (notFound(err)) throw new PinUnreadable({ name, version, hash }, err);
      throw err;
    }
  }

  /** unconfirmed: the looser keys (relaxationKey strings) of lane, version hash, this host has not confirmed. */
  async unconfirmed(lane: Pick<Lane, 'steps'>, hash: string): Promise<string[]> {
    const keys = looserKeys(lane).map(relaxationKey);
    if (keys.length === 0) return [];
    try {
      return await unconfirmedRelaxations(this.#o.dataDir, hash, keys);
    } catch (err) {
      this.#o.log?.(`daemon: this host's lane confirmations are unreadable (nothing counts as confirmed): ${errorText(err)}`);
      return keys;
    }
  }
}
