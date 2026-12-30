import { candidatePicks, type Catalog } from '@polyforge/contract';
import type { Harness } from '@polyforge/session/host';
import type { StationWiring } from './connect.ts';

export async function butlerPick(station: Pick<StationWiring, 'available' | 'catalog'>, cwd: string, chain?: readonly string[]) {
  if (!chain?.length) return await station.available('pi', 'butler') ? { harness: 'pi' as const, requested: undefined } : undefined;
  const catalogs: Partial<Record<Harness, Catalog | null>> = {};
  const readCatalog = async (harness: Harness) => station.catalog ? await station.catalog(harness, cwd).catch(() => null) : null;
  for (const candidate of chain) {
    const pick = candidatePicks(candidate);
    if (!pick || !await station.available(pick.harness, 'butler').catch(() => false)) continue;
    if (pick.harness !== 'claude') {
      if (catalogs[pick.harness] === undefined) catalogs[pick.harness] = await readCatalog(pick.harness);
      const model = pick.requested.model!;
      if (catalogs[pick.harness]?.models.every(m => m.id !== model.id || (model.provider && m.provider !== model.provider))) continue;
    }
    return pick;
  }
}
