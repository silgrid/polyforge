// lanes.ts — the lane facts pf queue marks its rows by (polyforge#286
// dev.29 C2; Go: internal/polyforge/cli/config_workflows.go daemonFacts /
// readDaemonFacts, verbs_workflow.go laneMissing, projectLaneSets,
// laneResolver, missingLanes, missingLanesText). The station names its
// built-in lanes root (GET /status workflows_dir); a project's lane set is
// those lanes plus the user lanes of the workspace the mapping maps it to.

import type { Plan } from '@polyforge/pf-core/config';
import { decode, go, type GoType } from '@polyforge/pf-core/contract';
import { CodeLaneMissing, LaneSet, type Lane } from '@polyforge/pf-core/workflow';
import type { EngineTransport } from '../../kernel/op.ts';
import { callEngine } from '../../transport/index.ts';
import type { WIView } from './render.ts';

/** daemonFacts: the part of one GET /status read the queue marks use. */
export interface DaemonFacts {
  reachable: boolean;
  workflowsDir: string;
}

/** A read of the facts (one GET /status per call; nothing is cached, as in Go). */
export type FactsReader = () => Promise<DaemonFacts>;

const StatusDir: GoType<{ workflows_dir?: string }> = go.struct('cli.statusDir', () => [go.field('workflows_dir', go.string)]);

/** readDaemonFacts: one GET /status over engine; a failed read answers reachable=false. */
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

/** projectLaneSets: a project's lane set — the built-in lanes under root plus its mapped workspace's user lanes. */
export function projectLaneSets(root: string, m: Plan): (project: string) => LaneSet {
  return (project) => {
    let ws = '';
    try {
      ws = m.workspaceFor(project);
    } catch {
      ws = '';
    }
    return LaneSet.forWorkspace(root, ws);
  };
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

/** missingLanes: the queued items bound to a lane their project's set (setOf) does not carry, in id order; null when none. */
export function missingLanes(setOf: (project: string) => LaneSet, items: readonly WIView[]): LaneMissing[] | null {
  const out: LaneMissing[] = [];
  for (const it of items) {
    const bundle = it.bundle_name;
    if (it.status !== 'queued' || bundle === null || bundle === undefined || bundle === '') continue;
    if (!setOf(it.project ?? '').resolve(bundle).ok) out.push({ id: it.id ?? '', slug: it.slug ?? '', bundle, code: CodeLaneMissing });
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

/** queueMissingLanes: the WFC-123 rows of items through the mapping m; null when the station does not answer (its lane set is unknown) or none is. */
export async function queueMissingLanes(facts: FactsReader, m: Plan, items: readonly WIView[]): Promise<LaneMissing[] | null> {
  const f = await facts();
  if (!f.reachable || f.workflowsDir === '') return null;
  return missingLanes(projectLaneSets(f.workflowsDir, m), items);
}
