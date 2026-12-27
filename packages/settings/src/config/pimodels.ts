// pimodels.ts — the pi models a Cell's step agent can run. The ids come from
// <harnessRoot>/step-agent/models.json (`<provider>/<id>`, and the bare id
// when exactly one provider declares it): the same file `pf override
// --models` checks a pi candidate against (station jobs/overrides.ts, Go
// piModelsAcceptable).

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { decode } from '@polyforge/contract/host';
import { go } from '@polyforge/contract/host';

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
