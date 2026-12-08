// lanes.ts — the station's lane facts the verbs judge work items by
// (polyforge#286 dev.29 C2, C4, C5, C7 and C8, one copy since CDEDUP; Go:
// internal/polyforge/cli/config_workflows.go daemonFacts, readDaemonFacts,
// stepsWritable; verbs_workflow.go laneMissing, projectLaneSets,
// laneResolver, laneOf, missingLanes, missingLanesText). The station names
// its built-in lanes root (GET /status workflows_dir); a project's lane set
// is those lanes, the public workflows the project installed (dev.31
// REG-HOST: read through the station's /aihub proxy only when a lane is not
// found among the other two, each version from this host's lane cache under
// the CLI environment's data dir) and the user lanes of the workspace the
// mapping maps it to.

import type { AihubClient } from '@polyforge/pf-core/aihub';
import { dataDir, userHomeDir, type Plan } from '@polyforge/pf-core/config';
import { decode, go, type api, type cli as wire, type GoType, wistatus } from '@polyforge/pf-core/contract';
import {
  CodeLaneMissing, LaneCache, LaneSet, SourceBuiltin, SourcePublic, installedLanes, laneCacheDir, laneCacheRoot, lanePresent, pinnedLane,
  type InstalledLane, type Lane,
} from '@polyforge/pf-core/workflow';
import type { CliContext } from '../kernel/context.ts';
import type { EngineTransport } from '../kernel/op.ts';
import { callEngine } from '../transport/index.ts';

/** daemonFacts: the part of one GET /status read the workspace and lane faces use. */
export interface DaemonFacts {
  reachable: boolean;
  workflowsDir: string;
}

/** A read of the facts (one GET /status per call; nothing is cached, as in Go). */
export type FactsReader = () => Promise<DaemonFacts>;

const StatusDir: GoType<{ workflows_dir?: string }> = go.struct('cli.statusDir', () => [go.field('workflows_dir', go.string)]);

/**
 * readDaemonFacts: one GET /status over engine — Go's ctx.configDaemon():
 * the Host socket, stamped with the config scope's Cell or with none; a
 * failed read answers reachable=false, an unreadable body names no dir.
 */
export async function readDaemonFacts(engine: EngineTransport): Promise<DaemonFacts> {
  let raw: Buffer;
  try {
    raw = await callEngine(engine, 'GET', '/status');
  } catch {
    return { reachable: false, workflowsDir: '' };
  }
  let dir = '';
  try {
    dir = decode(StatusDir, raw.toString('utf8'))?.workflows_dir ?? '';
  } catch {
    // _ = json.Unmarshal(raw, &st): an unreadable body names no dir
  }
  return { reachable: true, workflowsDir: dir };
}

/** readDaemonFacts outside a config scope (Go's zero cfgScope): the Host socket, no Cell stamp. */
export function readHostFacts(cli: CliContext): Promise<DaemonFacts> {
  return readDaemonFacts(cli.engineFor('', cli.hostSocket()));
}

/** stepsWritable: a steps.* write needs the running station and its workflows dir; reason names why not. */
export function stepsWritable(f: DaemonFacts): { ok: boolean; reason: string } {
  if (!f.reachable) {
    return { ok: false, reason: 'the daemon is not reachable, so the step keys cannot be checked against its installed workflows; start the station (the workstation launcher runs it) and retry' };
  }
  if (f.workflowsDir === '') return { ok: false, reason: 'the daemon reports no workflows dir, so the step keys cannot be checked' };
  return { ok: true, reason: '' };
}

/** projectLaneSets: a project's lane set — the built-in lanes under root, its installs when given, and its mapped workspace's user lanes ("" when unmapped). */
export function projectLaneSets(root: string, m: Plan, installed: ReadonlyMap<string, readonly InstalledLane[]> | null = null): (project: string) => LaneSet {
  return (project) => {
    let ws = '';
    try {
      ws = m.workspaceFor(project);
    } catch {
      ws = '';
    }
    return LaneSet.forWorkspace(root, ws, installed?.get(project) ?? []);
  };
}

/** The lane installs (AihubClient.laneInstalls through the station's /aihub proxy). */
export type InstallsHub = Pick<AihubClient, 'laneInstalls' | 'workflowArchive'>;

/** A reader of the installed public workflows a project may choose (the AIHub's, the same for every project). */
export type InstallsOf = (project: string) => Promise<InstalledLane[]>;

/** hostLaneCache: this host's lane cache as the CLI environment names it (<data-dir>/lanes; the station fills it). */
export function hostLaneCache(env: Readonly<Record<string, string | undefined>>): string {
  return laneCacheRoot(dataDir(userHomeDir(env), env));
}

/**
 * fillCache: the lane directory of a public version in this host's lane cache, fetched through the station's /aihub
 * proxy and checked when absent (an unbounded fill: pf never sweeps or evicts the station's cache); null when it
 * cannot be had (the lane then reads as unknown: a requirement it might declare is assumed).
 */
export async function fillCache(hub: () => Promise<InstallsHub>, cacheRoot: string, name: string, hash: string): Promise<string | null> {
  try {
    const cache = new LaneCache(cacheRoot);
    return await cache.ensure(hash, name, async (h) => (await hub()).workflowArchive(h), [], { bound: false });
  } catch {
    return null;
  }
}

/**
 * installsReader: the AIHub's installed public workflows, read once per reader whatever the project asks; none on an
 * AIHub without the registry (registryAbsent) or after any failed read — the lane then reads as missing, as before.
 * With fetch, each installed version is filled into this host's lane cache (fillCache).
 */
export function installsReader(hub: () => Promise<InstallsHub>, cacheRoot: string, opts: { fetch?: boolean } = {}): InstallsOf {
  let read: Promise<InstalledLane[]> | undefined;
  return () => {
    read ??= (async () => {
      let lanes: InstalledLane[];
      try {
        lanes = installedLanes((await (await hub()).laneInstalls()).installs, cacheRoot);
      } catch {
        return [];
      }
      if (opts.fetch) for (const l of lanes) await fillCache(hub, cacheRoot, l.name, l.hash);
      return lanes;
    })();
    return read;
  };
}

/** withInstalls: set, or — when it lacks bundle — the same set over project's installs (read only then). */
export async function withInstalls(set: LaneSet, bundle: string, installs: InstallsOf | null, project: string): Promise<LaneSet> {
  if (installs === null || set.builtin === '' || set.resolve(bundle).ok) return set;
  const inst = await installs(project);
  return inst.length === 0 ? set : new LaneSet(set.builtin, set.user, inst);
}

/** laneResolver: the lane a project's work item bound to bundle runs on; null when it cannot be read (read as requiring acceptance). */
export function laneResolver(f: DaemonFacts, m: Plan): (project: string, bundle: string) => Lane | null {
  return (project, bundle) => {
    if (!f.reachable || f.workflowsDir === '') return null;
    try {
      return projectLaneSets(f.workflowsDir, m)(project).load(bundle).lane;
    } catch {
      return null;
    }
  };
}

/**
 * laneOf: the lane a project's work item runs, over one fresh read of the station's facts, judged through the mapping
 * of the Cell the invocation routes to — by its pin when it has one (a public version from this host's lane cache,
 * filled through the station's /aihub proxy when absent), else by name, a lane neither built-in nor the workspace's
 * looked up among the project's installs; null (read as a lane requiring acceptance) when a mapping or the lane
 * cannot be read.
 */
export async function laneOf(cli: CliContext, project: string, bundle: string, pin: api.LanePin | null = null): Promise<Lane | null> {
  let plan: Plan;
  try {
    ({ plan } = await cli.routedCellMapping());
  } catch {
    return null;
  }
  const f = await readHostFacts(cli);
  if (!f.reachable || f.workflowsDir === '') return null;
  const hub = () => cli.aihub();
  const cacheRoot = hostLaneCache(cli.env);
  try {
    const base = projectLaneSets(f.workflowsDir, plan)(project);
    if (pin !== null) {
      // a work item keeps the version it was bound to, whatever the project installs now (review S2)
      if (pin.source === SourceBuiltin && !lanePresent(f.workflowsDir, bundle)) {
        const set = new LaneSet(base.builtin, base.user, await installsReader(hub, cacheRoot, { fetch: true })(project));
        return pinnedLane(set, bundle, pin, (name, hash) => laneCacheDir(cacheRoot, hash, name));
      }
      const dir = pin.source === SourcePublic ? await fillCache(hub, cacheRoot, pin.name, pin.hash ?? '') : null;
      return pinnedLane(base, bundle, pin, () => dir);
    }
    const set = await withInstalls(base, bundle, installsReader(hub, cacheRoot, { fetch: true }), project);
    return set.load(bundle).lane;
  } catch {
    return null;
  }
}

/** laneMissing: one work item a claim refuses because its lane is not in its workspace's lane set (WFC-123). */
export interface LaneMissing {
  id: string;
  slug?: string;
  bundle: string;
  code: string;
}
export const LaneMissing: GoType<LaneMissing> = go.struct<LaneMissing>('cli.laneMissing', () => [
  go.field('id', go.string),
  go.field('slug', go.string, 'omitempty'),
  go.field('bundle', go.string),
  go.field('code', go.string),
]);

/**
 * missingLanes: the items in preparation (draft, needs_owner, ready) bound to a lane their project's set (setOf) does not carry — nor, when installs is
 * given, the project's installed public workflows (read only for such an item) — in id order; null when none.
 */
export async function missingLanes(setOf: (project: string) => LaneSet, items: readonly Partial<wire.WIView>[], installs: InstallsOf | null = null): Promise<LaneMissing[] | null> {
  const out: LaneMissing[] = [];
  for (const it of items) {
    const bundle = it.bundle_name;
    if (!wistatus.PrepStatuses.includes(it.status ?? '') || bundle === null || bundle === undefined || bundle === '') continue;
    const set = await withInstalls(setOf(it.project ?? ''), bundle, installs, it.project ?? '');
    if (!set.resolve(bundle).ok) out.push({ id: it.id ?? '', slug: it.slug ?? '', bundle, code: CodeLaneMissing });
  }
  if (out.length === 0) return null;
  out.sort((a, b) => Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)));
  return out;
}

/** missingLanesText: the WFC-123 rows as one line. */
export function missingLanesText(rows: readonly LaneMissing[]): string {
  const parts = rows.map((m) => `${m.slug || m.id} (lane ${m.bundle})`);
  return `${CodeLaneMissing}: ${rows.length} queued work item(s) bound to a lane outside their workspace's lane set — a claim refuses them and they stay queued: ${parts.join(', ')}; re-bind each to a lane of the set (pf file edit <wi> --bundle <lane>) or cancel it`;
}
