// pimodels.ts — the pi models a Cell's step agent can run, and each step's
// chain narrowed to them at dispatch (polyforge#316). The ids come from
// <harnessRoot>/step-agent/models.json (`<provider>/<id>`, and the bare id
// when exactly one provider declares it): the same file `pf override
// --models` checks a pi candidate against (station jobs/overrides.ts, Go
// piModelsAcceptable). Claude candidates are never narrowed — this machine
// keeps no trusted Claude model list; a model-class failure rotates past one.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { decode } from '../../../contract/index.ts';
import { go } from '../../../contract/index.ts';
import { Pi, parseCandidate } from '../../../workitem/src/config/candidate.ts';
import { DefaultTierName, type Catalog } from './compose.ts';

interface ModelsDocT {
  providers?: Record<string, { models?: ({ id?: string } | null)[] | null } | null> | null;
}
const ModelsDoc = go.struct<ModelsDocT>('', () => [
  go.field('providers', go.map(go.struct('', () => [go.field('models', go.slice(go.struct('', () => [go.field('id', go.string)])))]))),
]);

/** The pi model ids <harnessRoot>/step-agent/models.json declares; null when the file is missing or does not parse. */
export async function readPiModels(harnessRoot: string): Promise<Set<string> | null> {
  let raw: string;
  try {
    raw = await readFile(join(harnessRoot, 'step-agent', 'models.json'), 'utf8');
  } catch {
    return null;
  }
  let doc: ModelsDocT;
  try {
    doc = decode(ModelsDoc, raw) ?? {};
  } catch {
    return null;
  }
  const out = new Set<string>();
  const bare = new Map<string, number>();
  for (const [prov, p] of Object.entries(doc.providers ?? {})) {
    for (const m of p?.models ?? []) {
      const id = m?.id ?? '';
      if (id === '') continue;
      out.add(prov + '/' + id);
      bare.set(id, (bare.get(id) ?? 0) + 1);
    }
  }
  for (const [id, n] of bare) if (n === 1) out.add(id);
  return out;
}

/** list without the pi candidates accept lacks (a candidate that does not parse is kept: the load-time validators own it). */
function runnable(list: readonly string[], accept: ReadonlySet<string>): string[] {
  return list.filter((c) => {
    try {
      const p = parseCandidate(c);
      return p.harness !== Pi || accept.has(p.model);
    } catch {
      return true;
    }
  });
}

/**
 * runnableChains: each step's composed chain narrowed to what this Cell can run. A chain the narrowing empties falls
 * back to the host default chain (step_tiers.default), narrowed the same way; when that is empty too the step is named
 * in `unrunnable` and keeps an empty chain, so its dispatch runs on the harness adapter's default model. A chain that
 * was empty before the narrowing (a present-empty list governs) stays as it was.
 */
export function runnableChains(
  lists: ReadonlyMap<string, string[]>,
  accept: ReadonlySet<string>,
  catalog: Catalog,
): { lists: Map<string, string[]>; unrunnable: string[] } {
  const fallback = runnable(catalog?.get(DefaultTierName) ?? [], accept);
  const out = new Map<string, string[]>();
  const unrunnable: string[] = [];
  for (const [step, list] of lists) {
    if (list.length === 0) {
      out.set(step, list);
      continue;
    }
    const kept = runnable(list, accept);
    if (kept.length > 0) out.set(step, kept);
    else if (fallback.length > 0) out.set(step, [...fallback]);
    else {
      out.set(step, []);
      unrunnable.push(step);
    }
  }
  return { lists: out, unrunnable };
}
