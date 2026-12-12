// contract-adapt.ts — the contract adapters: a lane that declares an earlier workflow contract (MinContractVersion <=
// N < ContractVersion) is rewritten, key tree to key tree, into the current contract before the loader judges it, so
// the executor only ever sees the current model. Each adapter rewrites one version into the next; a chain runs them in
// order. Go twin: internal/common/workflow/contract_adapt.go. conformance/tables/contract-adapt-vectors.json pins both,
// and the registry pin is red while a version of the window has no adapter or no vector.
//
// An adapter rewrites only what parses as the shape it expects and leaves anything else to the loader's own checks, so
// a malformed lane reports the same defects it would have reported as a current one.

import { MappingNode, ScalarNode, SequenceNode, decodeInt, type Node } from '@polyforge/kernel';
import { ContractVersion, MinContractVersion } from './contract.ts';

/** One adapter: the lane key tree of contract `from` rewritten into contract `to` (= from + 1). */
export interface ContractAdapter {
  from: number;
  to: number;
  /** rewrite edits the workflow.yaml root mapping in place */
  rewrite(root: Node): void;
  /** what the rewrite maps, for `pf workflows check/show` and the upgrade notes; fixed per adapter */
  notes: readonly string[];
}

/** How a lane was read: the contract it declares and the notes of every adapter it went through. */
export interface Adapted {
  from: number;
  notes: string[];
}

/** dropKey removes every pair of mapping m whose key is the plain scalar `key`. */
function dropKey(m: Node, key: string): void {
  if (m.kind !== MappingNode) return;
  const kept: Node[] = [];
  for (let i = 0; i + 1 < m.content.length; i += 2) {
    const k = m.content[i]!;
    if (k.kind === ScalarNode && k.value === key) continue;
    kept.push(k, m.content[i + 1]!);
  }
  if (m.content.length % 2 === 1) kept.push(m.content[m.content.length - 1]!);
  m.content = kept;
}

/** mappingValue: the value of the first pair of mapping m keyed `key` (null when there is none). */
function mappingValue(m: Node, key: string): Node | null {
  if (m.kind !== MappingNode) return null;
  for (let i = 0; i + 1 < m.content.length; i += 2) {
    const k = m.content[i]!;
    if (k.kind === ScalarNode && k.value === key) return m.content[i + 1]!;
  }
  return null;
}

// Contract 2 removed the run-time question: a step no longer asks the owner. A gate is protected without a key, and a
// step that needs a person hands off blocked with its park; the lane text cannot be rewritten, so a step definition
// that still calls the removed verb fails at that call and the step-header's blocked hand-off applies.
const v1to2: ContractAdapter = {
  from: 1,
  to: 2,
  rewrite(root) {
    dropKey(root, 'owner_asks');
    const steps = mappingValue(root, 'steps');
    if (steps === null || steps.kind !== SequenceNode) return;
    for (const s of steps.content) dropKey(s, 'protected_stop');
  },
  notes: [
    'owner_asks dropped: a step no longer asks the owner at run time; a step that needs a person hands off blocked and the work item parks until someone answers',
    'protected_stop dropped: it guarded a stop the run-time question made; nothing replaces it (a gate is protected on its own)',
    'a step definition that still runs pf step ask fails at that call (unknown subcommand): hand off blocked with a park instead',
  ],
};

/** ContractAdapters: every adapter of the window, oldest first. */
export const ContractAdapters: readonly ContractAdapter[] = [v1to2];

/**
 * declaredContract: the contract a workflow.yaml root mapping declares, read the way the loader reads it (the first
 * `contract` pair, an integer scalar); null when there is none the loader would accept.
 */
export function declaredContract(root: Node): number | null {
  const n = mappingValue(root, 'contract');
  if (n === null || n.kind !== ScalarNode || n.tag !== '!!int') return null;
  const v = decodeInt(n);
  if (v === null || v < BigInt(Number.MIN_SAFE_INTEGER) || v > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(v);
}

/**
 * adaptLane rewrites root from contract `from` into ContractVersion, adapter by adapter, and answers how (null when
 * `from` is outside [MinContractVersion, ContractVersion): the current version needs nothing, any other the loader
 * refuses). A missing link is a build defect the registry pin catches.
 */
export function adaptLane(root: Node, from: number): Adapted | null {
  if (from < MinContractVersion || from >= ContractVersion) return null;
  const notes: string[] = [];
  for (let v = from; v < ContractVersion; v++) {
    const a = ContractAdapters.find((x) => x.from === v);
    if (a === undefined) throw new Error(`workflow: no contract adapter from ${v} to ${v + 1}`);
    a.rewrite(root);
    notes.push(...a.notes);
  }
  return { from, notes };
}
