// schema.ts — the lane file's JSON Schema, rendered from the registry
// (port of internal/common/workflow/schema.go, polyforge#286 dev.29 B1):
// the bytes of workflows/_schema/workflow-<ContractVersion>.schema.json, an
// editor's aid — the loader alone judges a lane.

import { encodeLine } from '../contract/gojson.ts';
import { go } from '../contract/gotype.ts';
import { ContractVersion } from './contract.ts';
import {
  budgetKeys, defaultsKeys, fastCheckProofKeys, hubKeys, landingLockKeys, laneKeys, object, onFailKeys,
  resourcesKeys, stepKeys, uncountedRewindsKeys, type KeySpec,
} from './registry.ts';

/** SchemaDir: the directory beside the lanes that holds the lane schema. */
export const SchemaDir = '_schema';

/** SchemaFile: the lane schema's file name for contract version n. */
export function schemaFile(n: number): string {
  return `workflow-${n}.schema.json`;
}

/**
 * LaneSchema: the JSON Schema (draft-07) of a workflow.yaml under
 * ContractVersion, as Go's json.Encoder (no HTML escaping, two-space
 * indent) writes it.
 */
export function laneSchema(): string {
  const s = object(laneKeys);
  s['$schema'] = 'http://json-schema.org/draft-07/schema#';
  s['title'] = `workflow.yaml (workflow contract ${ContractVersion})`;
  s['description'] = `A lane's workflow.yaml under workflow contract ${ContractVersion}, generated from the contract registry: each key's own value. The rules across keys, the step definitions, skills and placeholders are the lane loader's (\`pf workflows validate\`); docs/reference/workflow-contract.md.`;
  return encodeLine(go.any, s, { escapeHTML: false, indent: '  ' });
}

/** laneFileKeySets: the key sets of the lane file, each of whose keys carries a Schema. */
export function laneFileKeySets(): Map<string, ReadonlyMap<string, KeySpec>> {
  return new Map<string, ReadonlyMap<string, KeySpec>>([
    ['lane', laneKeys], ['defaults', defaultsKeys], ['step', stepKeys],
    ['fast_check_proof', fastCheckProofKeys],
    ['facts_proof', fastCheckProofKeys],
    ['on_fail', onFailKeys], ['budget', budgetKeys], ['resources', resourcesKeys],
    ['hub', hubKeys], ['uncounted_rewinds', uncountedRewindsKeys],
    ['landing_lock', landingLockKeys],
  ]);
}
