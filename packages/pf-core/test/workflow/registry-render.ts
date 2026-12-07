// registry-render.ts — the contract registry rendered for the tests that pin it (moved out of src: no production
// caller; polyforge#286 dev.30 D3): registryDump is testdata/contract.v1.golden (port of Go's RegistryDump) and
// laneSchema is workflows/_schema/workflow-<ContractVersion>.schema.json (port of internal/common/workflow/schema.go,
// whose generator is tools/laneschema) — an editor's aid; the loader alone judges a lane.

import { encodeLine } from '../../src/contract/gojson.ts';
import { go } from '../../src/contract/gotype.ts';
import { Codes, ContractVersion } from '../../src/workflow/contract.ts';
import { sortedGo } from '../../src/gostd/text.ts';
import {
  accessKeys, budgetKeys, defaultsKeys, defKeys, fastCheckProofKeys, hubKeys, laneKeys, object, onFailKeys, Properties,
  recordProofKeys, removedKeys, resourcesKeys, skillKeys, stepKeys, type JSONSchema, type KeySpec,
} from '../../src/workflow/registry.ts';

/** The shared tree's directory name (workflow.go SharedDir). */
const SharedDir = '_shared';

/** One closed key set of the contract and its name in the dump. */
export interface KeySet {
  readonly name: string;
  readonly keys: ReadonlyMap<string, KeySpec>;
}

/** keySets: every closed key set, in the dump's order. */
export function keySets(): KeySet[] {
  return [
    { name: 'lane', keys: laneKeys }, { name: 'defaults', keys: defaultsKeys }, { name: 'step', keys: stepKeys },
    { name: 'fast_check_proof', keys: fastCheckProofKeys },
    { name: 'facts_proof', keys: fastCheckProofKeys },
    { name: 'record_proof', keys: recordProofKeys },
    { name: 'on_fail', keys: onFailKeys }, { name: 'resources', keys: resourcesKeys }, { name: 'hub', keys: hubKeys },
    { name: 'access', keys: accessKeys }, { name: 'budget', keys: budgetKeys }, { name: 'definition', keys: defKeys }, { name: 'skill', keys: skillKeys },
  ];
}

/** enumValues: the closed values a key's schema allows (its enum, or its items' enum, an anyOf's enums among them). */
export function enumValues(s: JSONSchema | null): string[] {
  if (s === null) return [];
  const items = s['items'];
  if (items !== undefined && typeof items === 'object' && items !== null) s = items as JSONSchema;
  const vs = s['enum'];
  const out = Array.isArray(vs) ? [...(vs as string[])] : [];
  const alts = s['anyOf'];
  for (const a of Array.isArray(alts) ? (alts as JSONSchema[]) : []) if (Array.isArray(a['enum'])) out.push(...(a['enum'] as string[]));
  return out;
}

/** RegistryDump: the whole registry as stable text (contract.v1.golden). */
export function registryDump(): string {
  let b = `contract ${ContractVersion}\n`;
  const section = (title: string, keys: ReadonlyMap<string, KeySpec>) => {
    b += `\n[${title}]\n`;
    for (const k of sortedGo(keys.keys())) b += `${k}: ${keys.get(k)!.type}\n`;
  };
  for (const ks of keySets()) section(ks.name + ' keys', ks.keys);
  b += '\n[removed keys]\n';
  for (const where of sortedGo(removedKeys.keys())) {
    const m = removedKeys.get(where)!;
    for (const k of sortedGo(m.keys())) b += `${where}.${k}: ${m.get(k)}\n`;
  }
  b += '\n[properties]\n';
  for (const k of sortedGo(Properties.keys())) b += `${k}: ${Properties.get(k)}\n`;
  b += '\n[placeholders]\n';
  b += '{{<var>}}: the step\'s vars (vars, vars_files)\n';
  b += '{{<param>}}: the step\'s params (params), at the dispatch\'s final value\n';
  b += '{{<fragment>}}: ' + SharedDir + '/<fragment>.md, inserted verbatim\n';
  b += '\n[error codes]\n';
  for (const c of sortedGo(Codes.keys())) b += `${c}: ${Codes.get(c)}\n`;
  b += '\n[required]\n';
  for (const ks of keySets()) {
    for (const k of sortedGo(ks.keys.keys())) if (ks.keys.get(k)!.required) b += `${ks.name}.${k}\n`;
  }
  b += '\n[values]\n';
  for (const ks of keySets()) {
    for (const k of sortedGo(ks.keys.keys())) {
      for (const v of enumValues(ks.keys.get(k)!.schema)) b += `${ks.name}.${k}: ${v}\n`;
    }
  }
  return b;
}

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
