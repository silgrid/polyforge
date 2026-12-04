// lanerig.ts — copied for the runtime-recover tests from test/runtime-state/lane.ts (D1a's lane fixture: the w079
// lane written to a capsule snapshot), so this lane's tests depend on no other lane's test files. polyforge#286
// dev.29 D1e.

// lane.ts — the D1a tests' lane fixtures (polyforge#286 dev.29 D1a): a
// lane's workflow.yaml with the contract header and a minimal definition
// per step (Go's workflowtest.WriteLane), loaded clean.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ContractVersion, load } from '@polyforge/pf-core/workflow';

/** Writes lane name under workflowsDir (front = the yaml after the header) and answers its dir; throws on any defect. */
export function writeLane(workflowsDir: string, name: string, front: string): string {
  const dir = join(workflowsDir, name);
  mkdirSync(join(dir, 'steps'), { recursive: true });
  writeFileSync(join(dir, 'workflow.yaml'), `contract: ${ContractVersion}\nname: ${name}\ndescription: test lane ${name}\n` + front);
  const first = load(dir);
  for (const s of first.lane?.steps ?? []) {
    writeFileSync(join(dir, 'steps', s.id + '.md'), `---\nname: ${s.id}\ndescription: test definition ${s.id}\n---\n\nRun ${s.id}.\n`);
  }
  const { errors } = load(dir);
  if (errors.length > 0) throw new Error(`lane fixture ${name}: ${JSON.stringify(errors)}`);
  return dir;
}

/** w79ParamsLane (runtime/w79_claim_params_test.go). */
export const w79ParamsLane = `max_rewinds: 3
steps:
  - { id: build, params: { image: base-img } }
  - { id: review, gate: true, on_fail: { target: build }, params: { image: base-img, flag: "" } }
  - { id: merge, skippable: true }
`;

/** w079Lane (runtime/workspace_compose_test.go). */
export const w079Lane = `defaults:
  model_candidates: [pi:prov/weak-a, pi:prov/weak-b]
steps:
  - { id: grill }
  - { id: fix, model_candidates: [pi:prov/flash, pi:prov/glm] }
  - { id: release, model_candidates: [pi:prov/glm] }
`;

/** Go's workflowtest.WriteLaneUnchecked: the lane written as given, its defects left in. */
export function writeLaneUnchecked(workflowsDir: string, name: string, front: string): string {
  const dir = join(workflowsDir, name);
  mkdirSync(join(dir, 'steps'), { recursive: true });
  writeFileSync(join(dir, 'workflow.yaml'), `contract: ${ContractVersion}\nname: ${name}\ndescription: test lane ${name}\n` + front);
  return dir;
}
