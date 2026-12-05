// steptiers.ts — doctor's `step tiers catalog` row (polyforge#286 dev.29
// C8; Go: internal/polyforge/cli/step_tiers.go stepTierCatalogCovers,
// stepTiersCatalogCheck; polyforge#143, #286). Every candidate the user
// wrote — the workspace yaml's steps.<project>.<step>.models and
// tiers.<project>.<tier>.models, and the [summarize] models — is named in
// the Host's [step_tiers] catalog. Outside it warns, never fails (the
// catalog is a tier layer a workspace list outranks, not an admission
// rule). An empty catalog skips; a placeholder is the yaml row's finding; a
// catalog tier no installed lane declares (`default` excepted) is
// information only.

import { DefaultTierName, isPlaceholder, loadWorkspaceYAML, bundles, parseCandidate, type Catalog, type WorkspaceConfig } from '@polyforge/pf-core/config';
import { LaneSet } from '@polyforge/pf-core/workflow';
import { compareGo } from '@polyforge/pf-core/gostd';
import type { DoctorRun } from './ladder.ts';
import { capRows, type Row } from './report.ts';

/** Go stepTierCatalogCovers: an entry without an effort covers the model at any effort; with one, the same effort only. */
export function stepTierCatalogCovers(catalog: Catalog, candidate: string): boolean {
  let c;
  try {
    c = parseCandidate(candidate);
  } catch {
    return true; // a malformed candidate is the load-time validators' refusal, never this row's
  }
  for (const list of catalog?.values() ?? []) {
    for (const entry of list) {
      let e;
      try {
        e = parseCandidate(entry);
      } catch {
        continue;
      }
      if (e.harness === c.harness && e.model === c.model && (e.effort === '' || e.effort === c.effort)) return true;
    }
  }
  return false;
}

/** Go stepTiersCatalogCheck: the row. */
export function stepTiersCatalogCheck(r: DoctorRun): Row {
  const catalog = r.cfg.stepTiers;
  if (catalog === null || catalog.size === 0) {
    return [
      'skip',
      "not run: the [step_tiers] catalog is empty — steps resolve from the workspace yaml and the lanes' defaults alone; fill it with `pf config set step_tiers.<tier> '[\"pi:…\"]' --host` (`default` serves the steps without a tier)",
    ];
  }
  let checked = 0;
  const warns: string[] = [];
  const note = (where: string, candidate: string) => {
    if (isPlaceholder(candidate)) return; // the workspace yaml row's finding
    checked++;
    if (!stepTierCatalogCovers(catalog, candidate)) warns.push(`${where} → ${candidate}`);
  };
  for (const ws of r.cfg.mapping.workspaces()) {
    let cfg: WorkspaceConfig | null;
    try {
      cfg = loadWorkspaceYAML(ws);
    } catch {
      continue; // the workspace yaml row fails on it already
    }
    if (cfg === null) continue;
    for (const [project, keys] of cfg.models ?? []) for (const [step, list] of keys) for (const cand of list) note(`steps.${project}.${step}`, cand);
    for (const [project, tiers] of cfg.tiers ?? []) for (const [tier, list] of tiers) for (const cand of list) note(`tiers.${project}.${tier}`, cand);
  }
  if (r.cfg.summarize !== null) for (const cand of r.cfg.summarize.models ?? []) note('summarize.models', cand);
  let info = '';
  if (r.status.workflows_dir !== '') {
    const laneTiers = new Set<string>();
    for (const ws of r.cfg.mapping.workspaces()) {
      let lanes;
      try {
        lanes = bundles(LaneSet.forWorkspace(r.status.workflows_dir, ws), '').lanes;
      } catch {
        continue;
      }
      for (const lane of lanes.values()) for (const tier of lane.defaults?.tiers?.keys() ?? []) laneTiers.add(tier);
    }
    const extra = [...catalog.keys()].filter((t) => t !== DefaultTierName && !laneTiers.has(t)).sort(compareGo);
    if (extra.length > 0) info = `; catalog tier(s) no installed lane declares (information only, never a warn): ${extra.join(', ')}`;
  }
  if (warns.length > 0) {
    warns.sort(compareGo);
    return [
      'warn',
      `${warns.length} of ${checked} user-written candidate(s) are not in the [step_tiers] catalog: ${capRows(warns).join(', ')} — a warn, never a fail (a workspace's own list outranks the catalog and still runs; the catalog is the Host's tier layer, not an admission rule): add each with \`pf config set step_tiers.<tier> '["…"]' --host\`, or drop the yaml entry to let the catalog govern${info}`,
    ];
  }
  return ['pass', `all ${checked} user-written candidate(s) are in the [step_tiers] catalog's ${catalog.size} tier(s)${info}`];
}
