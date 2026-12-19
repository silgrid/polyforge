// registry.ts — resolves one harness for one purpose against its adapter map and static facts.
// Static facts live in @polyforge/contract; this module holds only the runtime lookup and refusal.

import {
  candidateHarnesses, harnessFacts, type CandidateHarness, type HarnessFacts, type HarnessUse,
} from '@polyforge/contract';
import type { Adapter } from '../adapters/types.ts';

export type HarnessFactsTable = Readonly<Record<string, HarnessFacts>>;
export type HarnessAdapters = Readonly<Record<string, Adapter | undefined>>;

export type HarnessResolution =
  | { readonly ok: true; readonly harness: string; readonly use: HarnessUse; readonly facts: HarnessFacts; readonly adapter: Adapter }
  | { readonly ok: false; readonly refusal: string; readonly harness?: string; readonly use: HarnessUse };

/** Why a harness id cannot serve a use; unknown ids and unsupported uses are refused from the closed facts table. */
export function useRefusal(id: unknown, use: HarnessUse, factsTable: HarnessFactsTable = harnessFacts): string | undefined {
  if (typeof id !== 'string' || !Object.hasOwn(factsTable, id)) return `Unsupported harness: ${String(id)}`;
  const facts = factsTable[id]!;
  return facts.uses[use] ? undefined : `${facts.displayName} does not support ${use}`;
}

/** Resolves one harness id for a use; unknown ids, unsupported uses and missing adapters are refused, never guessed. */
export function resolveHarness(
  id: unknown,
  use: HarnessUse,
  adapters: HarnessAdapters,
  options: { readonly stepAdapters?: HarnessAdapters; readonly facts?: HarnessFactsTable } = {},
): HarnessResolution {
  const factsTable: HarnessFactsTable = options.facts ?? harnessFacts;
  if (typeof id !== 'string' || !Object.hasOwn(factsTable, id)) {
    return { ok: false, refusal: `Unsupported harness: ${String(id)}`, ...(typeof id === 'string' ? { harness: id } : {}), use };
  }
  const facts = factsTable[id]!;
  if (!facts.uses[use]) return { ok: false, refusal: `${facts.displayName} does not support ${use}`, harness: id, use };
  const adapter = (use === 'step' ? options.stepAdapters?.[id] : undefined) ?? adapters[id];
  if (!adapter) return { ok: false, refusal: `${facts.displayName} adapter is unavailable`, harness: id, use };
  return { ok: true, harness: id, use, facts, adapter };
}

/** A registry over the closed harness set; `resolve` is the one lookup callers use. */
export function createHarnessRegistry(adapters: Record<CandidateHarness, Adapter>,
  stepAdapters?: Partial<Record<CandidateHarness, Adapter>>, facts?: HarnessFactsTable) {
  const map: Record<string, Adapter | undefined> = { ...adapters };
  const stepMap: Record<string, Adapter | undefined> | undefined = stepAdapters ? { ...stepAdapters } : undefined;
  return {
    ids: candidateHarnesses,
    resolve: (id: unknown, use: HarnessUse) => resolveHarness(id, use, map,
      { ...(stepMap ? { stepAdapters: stepMap } : {}), ...(facts ? { facts } : {}) }),
  };
}
