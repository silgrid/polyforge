import { statSync } from 'node:fs';
import { DefaultTierName, isPlaceholder, PlaceholderPrefix, type Catalog } from '@polyforge/settings';
import { parseCandidate } from '@polyforge/contract/host';
import {
  FileName, loadWorkspaceYAML, pathFor, projectKeys, staleKeys, StaleKeyHint, type WorkspaceConfig,
} from '@polyforge/workspace';
import { resolvePath, type Plan } from '@polyforge/settings';
import { compareNames } from './gofs.ts';
import { capRows, type Row } from './report.ts';
import type { DoctorPorts } from './ladder.ts';
import { errorText } from '@polyforge/kernel';

export function unmappedProjectKeys(cfg: WorkspaceConfig | null, mapped: readonly string[]): string[] {
  return (projectKeys(cfg) ?? []).filter((p) => !mapped.includes(p));
}

export async function workspaceYamlCheck(
  m: Plan,
  dirs: Map<string, string[]> | null,
  catalog: Catalog,
  workflowsDir: string,
  daemonUp: boolean,
  extensionsPointer: string,
  laneHeaders: DoctorPorts['laneHeaders'],
): Promise<Row> {
  const fails: string[] = [];
  let present = 0;
  let withSteps = 0;
  const stale: string[] = [];
  const staleParams: string[] = [];
  const unjudged: string[] = [];
  const placeholders: string[] = [];
  const unmappedKeys: string[] = [];
  const retired = new Set<string>();
  const unreadRows = [...(catalog?.keys() ?? [])].filter((t) => t !== DefaultTierName).sort(compareNames);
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
    let lanes;
    try {
      lanes = await laneHeaders(workflowsDir, ws);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).path === workflowsDir) {
        fails.push(`${workflowsDir}: the installed workflows are unreadable: ${errorText(err)}`);
        continue;
      }
      unjudged.push(`${pathFor(ws)}: its step keys are not judged — ${errorText(err)} (the \`workflow lanes\` row)`);
      continue;
    }
    for (const key of staleKeys(cfg, lanes) ?? []) {
      const target = key.split('.')[3] === 'params' ? staleParams : stale;
      target.push(`${pathFor(ws)}: ${key}`);
    }
    for (const project of m.projectsOf(ws) ?? []) {
      const models = cfg?.models?.get(project);
      for (const lane of lanes) {
        for (const step of lane.steps) {
          if (step.run !== 'session') continue;
          const candidates = models?.get(step.id) ?? models?.get('default') ?? catalog?.get(DefaultTierName) ?? [];
          try {
            for (const candidate of candidates) parseCandidate(candidate);
          } catch (err) {
            fails.push(errorText(err));
            continue;
          }
          if (candidates[0] && isPlaceholder(candidates[0])) {
            placeholders.push(`${project}/${lane.lane}/${step.id} → ${candidates[0]}`);
          }
        }
      }
    }
  }
  const parts: string[] = [];
  if (fails.length > 0) parts.push(fails.join('; ') + ' — a claim of these projects is refused (DAEMON-414) until fixed');
  let staleNote = '';
  const add = (s: string) => {
    if (staleNote !== '') staleNote += '; ';
    staleNote += s;
  };
  if (stale.length > 0) add(`${stale.length} stale key(s) name no step of an installed lane and govern nothing: ${stale.join(', ')} — rename or delete each (${StaleKeyHint})`);
  if (staleParams.length > 0) {
    add(`${staleParams.length} param value(s) set a param no lane of the set declares for its step and govern nothing: ${staleParams.join(', ')} — declare the param in the lane header (params) or delete each`);
  }
  if (unmappedKeys.length > 0) {
    add(`${unmappedKeys.length} project key(s) name a project no Cell of this machine maps in that directory and govern nothing: ${unmappedKeys.join(', ')} — map the project there in a Cell's [workspace] section or delete its keys`);
  }
  if (unjudged.length > 0) add(unjudged.join('; '));
  if (retired.size > 0) {
    add(
      `${retired.size} place(s) still carry the retired capability tier, accepted and never read: ${capRows([...retired].sort(compareNames)).join('; ')} — delete each (a step runs on the workspace yaml's lists, else the host default chain step_tiers.default)`,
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
