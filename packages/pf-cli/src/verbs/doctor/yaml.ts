// yaml.ts — `pf doctor`'s "workspace yaml" row (polyforge#286 dev.29 C8;
// Go: internal/polyforge/cli/verbs_doctor.go workspaceYamlCheck,
// config_yaml_edit.go unmappedProjectKeys). Every mapped workspace's
// .polyforge.yaml and the station's installed lanes load the way a claim
// loads them (the refusal it would meet, DAEMON-414, surfaced first); each
// workspace's steps resolve over its own lane set. A per-step key naming no
// step of the set, a param value no lane declares, a project key no Cell
// maps in that directory and a step that would run on a placeholder model
// are warns; without the station's workflows dir the per-step keys are
// unjudged (a warn, never a pass). The capability tier's retired keys
// (polyforge#316) are warns too: a yaml's `tiers:` section, a lane's
// model_tier / defaults.tiers and a [step_tiers] row other than `default`
// are accepted and never read. A key the built-in and user lanes leave
// stale is judged again over the public workflows its project installs
// (dev.31 REG-HOST review R4: the lane set's third source; read only then).
// A `schedules:` entry naming no schedule of the Bundle or the workspace, or
// a param its schedule does not declare, is a warn: it governs nothing. A
// schedule a project installs from AIHub is not judged here.
//
// dev.29: the row no longer collects the claude steps — their consumer, the
// `harness claude` row, is gone (owner 12-04, merged into M4); a candidate
// whose harness does not parse is still this row's fail.

import { statSync } from 'node:fs';
import { join } from 'node:path';
import {
  bundles, DefaultTierName, FileName, isPlaceholder, loadWorkspaceYAML, pathFor, PlaceholderPrefix, projectKeys, resolvePath, resolveSteps,
  staleKeys, StaleKeyHint, staleScheduleKeys, stepResolutionHarnesses, type Catalog, type Plan, type WorkspaceConfig,
} from '@polyforge/pf-core/config';
import { BuiltinSchedulesDir, LaneSet, loadSchedule, scheduleDirs, UserLanesError, WorkspaceSchedulesDir, type InstalledLane } from '@polyforge/pf-core/workflow';
import { hostLaneCache, installsReader, type InstallsHub } from '../../shared/lanes.ts';
import { extensionsPointer } from '../../kernel/command.ts';
import { compareGo } from '@polyforge/pf-core/gostd';
import { capRows, type Row } from './report.ts';
import { errorText } from '@polyforge/pf-core/errors';

/** Go unmappedProjectKeys: cfg's project keys not among mapped. */
export function unmappedProjectKeys(cfg: WorkspaceConfig | null, mapped: readonly string[]): string[] {
  return (projectKeys(cfg) ?? []).filter((p) => !mapped.includes(p));
}

/** workspace.Bundles with its error ignored, as the doctor reads it. */
function bundlesOf(set: LaneSet): ReturnType<typeof bundles> {
  try {
    return bundles(set, '');
  } catch {
    return { lanes: new Map(), bad: new Map() };
  }
}

/** knownSchedules: name → declared params of the Bundle's schedules and the workspace's own (a later name wins). */
function knownSchedules(workflowsDir: string, ws: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const [root, builtin] of [[join(workflowsDir, BuiltinSchedulesDir), true], [join(ws, '.polyforge', WorkspaceSchedulesDir), false]] as const) {
    for (const dir of scheduleDirs(root)) {
      const { schedule } = loadSchedule(dir, { builtin });
      out.set(schedule?.name ?? dir.split('/').pop()!, new Set(Object.keys(schedule?.params ?? {})));
    }
  }
  return out;
}

/** Go workspaceYamlCheck (dirs: dirProjects limited to this Cell's first-judged directories; null = not judged). */
export function workspaceYamlCheck(
  m: Plan,
  dirs: Map<string, string[]> | null,
  catalog: Catalog,
  workflowsDir: string,
  daemonUp: boolean,
  installedOf: ReadonlyMap<string, readonly InstalledLane[]> | null = null,
): Row {
  const fails: string[] = [];
  const { bad } = bundlesOf(new LaneSet(workflowsDir, ''));
  const badBundles = [...bad].map(([name, err]) => `bundle ${name}: ${errorText(err)}`).sort(compareGo);
  let present = 0;
  let withSteps = 0;
  const stale: string[] = [];
  const staleParams: string[] = [];
  const unjudged: string[] = [];
  const placeholders: string[] = [];
  const unmappedKeys: string[] = [];
  const staleSchedules: string[] = [];
  // polyforge#316: the retired capability-tier keys, each once (a lane every workspace's set shares is named once)
  const retired = new Set<string>();
  const unreadRows = [...(catalog?.keys() ?? [])].filter((t) => t !== DefaultTierName).sort(compareGo);
  if (unreadRows.length > 0) retired.add(`cli.toml [step_tiers] ${unreadRows.join(', ')}`);
  for (const ws of m.workspaces()) {
    try {
      statSync(pathFor(ws));
      present++;
    } catch {
      // no yaml here
    }
    let cfg: WorkspaceConfig | null;
    try {
      cfg = loadWorkspaceYAML(ws);
    } catch (err) {
      fails.push(errorText(err));
      continue;
    }
    const mapped = dirs?.get(resolvePath(ws));
    if (mapped !== undefined) {
      for (const p of unmappedProjectKeys(cfg, mapped)) unmappedKeys.push(`${pathFor(ws)}: ${p}`);
    }
    if (cfg !== null && (cfg.models?.size ?? 0) > 0) withSteps++;
    if (cfg?.tiers) retired.add(`${pathFor(ws)}: tiers`);
    if (workflowsDir === '') continue;
    if (cfg?.schedules) for (const k of staleScheduleKeys(cfg, knownSchedules(workflowsDir, ws))) staleSchedules.push(pathFor(ws) + ': ' + k);
    const set = LaneSet.forWorkspace(workflowsDir, ws, installedOf?.get(ws) ?? []);
    let keys: string[] = [];
    try {
      keys = staleKeys(cfg, set) ?? [];
    } catch (err) {
      if (err instanceof UserLanesError) {
        // only the workspace's user lanes are unknown: the built-in lanes still answer
        unjudged.push(`${pathFor(ws)}: its step keys are not judged — ${err.message} (the \`workflow lanes\` row)`);
      } else {
        fails.push(`${pathFor(ws)}: the installed workflows are unreadable, so the step keys cannot be checked: ${errorText(err)}`);
        continue;
      }
    }
    for (const k of keys) {
      // a steps.<project>.<step>.params.<name> key names a step that exists; what no lane declares is the param
      const parts = k.split('.');
      if (parts.length >= 5 && parts[3] === 'params') {
        staleParams.push(pathFor(ws) + ': ' + k);
        continue;
      }
      stale.push(pathFor(ws) + ': ' + k);
    }
    const { lanes } = bundlesOf(set);
    const names = [...lanes.keys()].sort(compareGo);
    for (const name of names) {
      const keys = lanes.get(name)!.retiredKeys();
      if (keys.length > 0) retired.add(`bundle ${name} (${lanes.get(name)!.dir}): ${keys.join(', ')}`);
    }
    for (const project of m.projectsOf(ws) ?? []) {
      for (const name of names) {
        for (const r of resolveSteps(name, lanes.get(name)!, cfg, project, null, catalog) ?? []) {
          try {
            stepResolutionHarnesses(r);
          } catch (err) {
            fails.push(errorText(err));
            continue;
          }
          if ((r.models ?? []).length > 0 && isPlaceholder(r.models![0]!)) {
            placeholders.push(`${r.project}/${r.bundle}/${r.step} → ${r.models![0]} (${r.modelsFrom})`);
          }
        }
      }
    }
  }
  const parts: string[] = [];
  if (fails.length > 0) parts.push(fails.join('; ') + ' — a claim of these projects is refused (DAEMON-414) until fixed');
  if (badBundles.length > 0) parts.push(badBundles.join('; ') + ' — a claim of a work item on such a bundle is refused until it is fixed');
  let staleNote = '';
  const add = (s: string) => {
    if (staleNote !== '') staleNote += '; ';
    staleNote += s;
  };
  if (stale.length > 0) add(`${stale.length} stale key(s) name no step of an installed lane and govern nothing: ${stale.join(', ')} — rename or delete each (${StaleKeyHint})`);
  if (staleParams.length > 0) {
    add(`${staleParams.length} param value(s) set a param no lane of the set declares for its step and govern nothing: ${staleParams.join(', ')} — declare the param in the lane's step entry (params) or delete each`);
  }
  if (staleSchedules.length > 0) {
    add(`${staleSchedules.length} schedules key(s) govern nothing: ${staleSchedules.join(', ')} — each names no schedule of the Bundle or the workspace, or a param its schedule does not declare; rename or delete each (a schedule a project installs from AIHub is not judged here)`);
  }
  if (unmappedKeys.length > 0) {
    add(`${unmappedKeys.length} project key(s) name a project no Cell of this machine maps in that directory and govern nothing: ${unmappedKeys.join(', ')} — map the project there in a Cell's [workspace] section or delete its keys`);
  }
  if (unjudged.length > 0) add(unjudged.join('; '));
  if (retired.size > 0) {
    add(
      `${retired.size} place(s) still carry the retired capability tier, accepted and never read: ${capRows([...retired].sort(compareGo)).join('; ')} — delete each (a step runs on its own model_candidates, else the workspace yaml's lists, else the host default chain step_tiers.default)`,
    );
  }
  if (placeholders.length > 0) {
    add(
      `${placeholders.length} step(s) would run on a placeholder model no gateway serves (the first resolved candidate is \`${PlaceholderPrefix}…\`): ${capRows(placeholders).join(', ')} — set the host default chain with \`pf config set step_tiers.default '["…"]' --host\`, or steps.<project>.default.models (or the step's key) in the workspace yaml`,
    );
  }
  if (parts.length > 0) {
    if (staleNote !== '') parts.push(staleNote);
    return ['fail', parts.join('; ') + '; ' + extensionsPointer];
  }
  if (staleNote !== '') return ['warn', `${present} ${FileName} file(s) load; ${staleNote}`];
  if (present === 0 && workflowsDir !== '') return ['pass', 'no mapped workspace carries a ' + FileName + "; every installed bundle's candidates name their harness"];
  if (present === 0) return ['pass', 'no mapped workspace carries a ' + FileName];
  if (workflowsDir === '' && withSteps === 0) return ['pass', `${present} ${FileName} file(s) load and declare no per-step keys`];
  if (workflowsDir === '' && !daemonUp) return ['warn', `${present} ${FileName} file(s) parse, but the per-step keys are unchecked: the daemon is unreachable, so its workflows dir is unknown`];
  if (workflowsDir === '') return ['warn', `${present} ${FileName} file(s) parse, but the per-step keys are unchecked: the daemon reported no workflows dir (an older daemon?)`];
  return ['pass', `${present} ${FileName} file(s) load; every per-step key is a step id of ${workflowsDir} and every candidate names its harness`];
}

/**
 * staleInstalls (review R4): per mapped workspace whose yaml names a step key the built-in and user lanes leave stale,
 * the public workflows the projects of those keys install (read through the station's /aihub proxy, each version
 * filled into this host's lane cache) — the set the row judges that workspace's keys over. Nothing is read for a
 * workspace with no stale key, or while the station or AIHub does not answer.
 */
export async function staleInstalls(m: Plan, workflowsDir: string, reachable: boolean, hub: () => Promise<InstallsHub>, env: Readonly<Record<string, string | undefined>>): Promise<Map<string, InstalledLane[]>> {
  const out = new Map<string, InstalledLane[]>();
  if (!reachable || workflowsDir === '') return out;
  const installs = installsReader(hub, hostLaneCache(env), { fetch: true });
  for (const ws of m.workspaces()) {
    let keys: string[];
    try {
      keys = staleKeys(loadWorkspaceYAML(ws), LaneSet.forWorkspace(workflowsDir, ws)) ?? [];
    } catch {
      continue;
    }
    const projects = [...new Set(keys.map((k) => k.split('.')[1] ?? '').filter((p) => p !== ''))];
    const lanes: InstalledLane[] = [];
    for (const p of projects) lanes.push(...(await installs(p)));
    if (lanes.length > 0) out.set(ws, lanes);
  }
  return out;
}
