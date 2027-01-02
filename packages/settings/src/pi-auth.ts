import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { object as record, type Catalog, type CatalogModel } from '@polyforge/contract';
import { valueOrUndefined } from './host-writes.ts';

export type PiCatalogLike = Pick<Catalog, 'defaultModel'> & {
  models: readonly (Pick<CatalogModel, 'id' | 'name' | 'providerName'> & { provider: string })[];
};

export type PiAuthorization = { provider: string; method: 'api-key' | 'oauth' | 'unknown' };

export function piSettings(catalog: PiCatalogLike | null | undefined, state: unknown) {
  if (!catalog) return;
  type Model = Omit<(typeof catalog.models)[number], 'provider' | 'providerName'>;
  const groups = new Map<string, { name: string; models: Model[] }>();
  for (const { provider, providerName, ...row } of catalog.models) {
    const group = groups.get(provider) ?? { name: providerName ?? provider, models: [] };
    if (!groups.has(provider)) groups.set(provider, group);
    group.models.push(row);
  }
  const native = catalog.defaultModel;
  const model = native?.provider ? `${native.provider} / ${native.id}` : undefined;
  const modelOptions = [...groups].flatMap(([provider, { name, models }]) => models.map(row => ({ value: `${provider} / ${row.id}`,
    label: `${row.name} · ${name}` })));
  const effort = valueOrUndefined(record(state)?.thinkingLevel);
  return { harnessDefaults: [{ harness: 'pi' as const, model, modelOptions, effort, effortDescription: '可用档位由模型决定。' }] };
}

export async function readPiAuthorizations(): Promise<PiAuthorization[] | undefined> {
  try {
    const data = record(JSON.parse(await readFile(join(homedir(), '.pi', 'agent', 'auth.json'), 'utf8')));
    if (!data) return;
    return Object.entries(data).flatMap(([provider, value]): PiAuthorization[] => {
      const entry = record(value);
      if (!entry || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(provider)) return [];
      const method = entry.type === 'api_key' ? 'api-key' : entry.type === 'oauth' ? 'oauth' : 'unknown';
      return [{ provider, method }];
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
  }
}
