// manualmodels.ts — the daemon-local record of `pf submit --models` lists
// (polyforge#286 dev.29 D1a; Go: internal/polyforge/runtime/manualmodels.go).
//
// A local operator choice, so it lives under the daemon's data dir —
// never in the capsule (the agent writes there, and the capsule travels).
// One file maps work item id → list; it survives a restart and a blocked
// end (the re-claim reads it back) and goes when the work item ends
// terminally here.

import { readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { decode, go, marshalIndent } from '../../../../contract/index.ts';
import { writeAsync } from '@polyforge/kernel';
import { stateFilePerm, type RuntimeCore } from '../../../../pf-engine/src/runtime/state/core.ts';
import { isNotExist } from '@polyforge/pf-core/gostd';

/** manual-models.json's shape: map[string][]string. */
export const manualModelsFile = go.map(go.slice(go.string));

/** Runtime.manualModelsPath: <dataDir>/manual-models.json. */
export function manualModelsPath(r: RuntimeCore): string {
  return join(r.cfg.dataDir ?? '', 'manual-models.json');
}

/** Runtime.readManualModelsFile: the record; missing, unreadable or unparsable is empty. */
export async function readManualModelsFile(r: RuntimeCore): Promise<Map<string, string[] | null>> {
  let raw: string;
  try {
    raw = await readFile(manualModelsPath(r), 'utf8');
  } catch {
    return new Map();
  }
  try {
    const m = decode(manualModelsFile, raw);
    if (m === null || m === undefined) return new Map();
    return new Map(Object.entries(m as Record<string, string[] | null>));
  } catch {
    return new Map();
  }
}

/** Runtime.writeManualModelsFile: the whole record (0600); an empty one removes the file. A failure is one stderr line. */
export async function writeManualModelsFile(r: RuntimeCore, m: Map<string, string[] | null>): Promise<void> {
  try {
    if (m.size === 0) {
      try {
        await unlink(manualModelsPath(r));
      } catch (err) {
        if (!isNotExist(err)) throw err;
      }
    } else {
      await writeAsync(manualModelsPath(r), Buffer.from(marshalIndent(manualModelsFile, m, '', '  ')), stateFilePerm);
    }
  } catch (err) {
    process.stderr.write(`runtime: manual models record write failed: ${(err as Error).message}\n`);
  }
}

/** Runtime.saveManualModels: records wi's list. */
export function saveManualModels(r: RuntimeCore, wi: string, models: string[] | null): Promise<void> {
  return r.manualMu.run(async () => {
    const m = await readManualModelsFile(r);
    m.set(wi, models);
    await writeManualModelsFile(r, m);
  });
}

/** Runtime.loadManualModels: wi's list, null when none. */
export function loadManualModels(r: RuntimeCore, wi: string): Promise<string[] | null> {
  return r.manualMu.run(async () => (await readManualModelsFile(r)).get(wi) ?? null);
}

/** Runtime.clearManualModels: drops wi's list (no write when it has none). */
export function clearManualModels(r: RuntimeCore, wi: string): Promise<void> {
  return r.manualMu.run(async () => {
    const m = await readManualModelsFile(r);
    if (!m.has(wi)) return;
    m.delete(wi);
    await writeManualModelsFile(r, m);
  });
}
