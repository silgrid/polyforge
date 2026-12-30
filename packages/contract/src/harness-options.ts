import { harnessFacts, isCandidateHarness, type CandidateHarness } from './candidate.ts';

export type ModelRef = { id: string; provider?: string };
export type HarnessPicks = { model?: ModelRef; effort?: string };
export type CatalogModel = ModelRef & { name: string; providerName?: string; resolvedModel?: string; efforts?: string[] };
export type Catalog = { models: CatalogModel[]; defaultModel?: ModelRef };
export type RuntimeOptions = HarnessPicks & { busy?: boolean; efforts?: string[] };
export type HarnessOptions = {
  requested: HarnessPicks;
  runtime: HarnessPicks & { efforts?: string[] };
  locked: boolean;
  catalog?: Catalog | null;
};
const effortNames = new Map(Object.entries({ off: '关闭', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高', ultra: '极限', persistent: '持续' }));
const effortNotes = new Map(Object.entries({ ultra: 'ultra：派子代理一起做，可能跑很久、很费额度', persistent: 'persistent：会跑很久、很费额度' }));
export const effortNote = (level: string) => effortNotes.get(level);
export const effortLabel = (level: string) => effortNames.get(level) ?? level;
export const managedPiProvider = /^polyforge-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function providerLabel(provider: string | undefined, names: ReadonlyMap<string, string>): string | undefined {
  return provider && managedPiProvider.test(provider) ? names.get(provider) || '第三方网关' : undefined;
}

export function nameProviders<T extends { models: (ModelRef & { providerName?: string })[] }>(catalog: T | null,
  names: ReadonlyMap<string, string>): T | null {
  return catalog && { ...catalog, models: catalog.models.map(row => {
    const providerName = providerLabel(row.provider, names);
    return providerName ? { ...row, providerName } : row;
  }) } as T;
}

export function label(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 256 && value.trim() && !/[\u0000-\u001f\u007f]/.test(value) ? value : undefined;
}

export function modelRef(value: unknown, harness?: CandidateHarness): ModelRef | undefined {
  const row = object(value);
  const id = label(row.id);
  if (!id || id.startsWith('-')) return;
  const requiresProvider = harness ? harnessFacts[harness]?.model.requiresProvider : undefined;
  if (row.provider === undefined) return requiresProvider === true ? undefined : { id };
  if (requiresProvider === false) return;
  const provider = label(row.provider);
  if (provider) return { id, provider };
}

export function sameModel(a: ModelRef | undefined, b: ModelRef | undefined): boolean {
  return a?.id === b?.id && a?.provider === b?.provider;
}

export function catalogModel(catalog: Catalog | null, model: ModelRef | undefined): CatalogModel | undefined {
  return catalog?.models.find(row => sameModel(row, model)) ??
    catalog?.models.find(row => row.resolvedModel && row.resolvedModel === model?.id);
}

export function readPicks(value: unknown, harness: CandidateHarness): HarnessPicks | undefined {
  if (!isCandidateHarness(harness)) return;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const row = object(value);
  if (Object.keys(row).some(key => key !== 'model' && key !== 'effort')) return;
  const facts = harnessFacts[harness];
  const model = row.model === undefined ? undefined : modelRef(row.model, harness);
  const effort = row.effort;
  if (row.model !== undefined && !model) return;
  if (effort !== undefined && (typeof effort !== 'string' || !facts.efforts.includes(effort))) return;
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

export function harnessChange(value: unknown): HarnessPicks | undefined {
  const row = object(value);
  if (row.model !== undefined && row.effort === undefined) {
    const model = modelRef(row.model);
    if (model) return { model };
  }
  if (row.model === undefined && /^[a-z]{1,16}$/.test(label(row.effort) ?? '')) return { effort: label(row.effort) };
}

const levels = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => Boolean(label(item))) : undefined;

export function parseHarnessOptions(value: unknown): HarnessOptions {
  const row = object(value);
  if (typeof row.locked !== 'boolean' || !row.requested || !row.runtime) {
    throw new Error('主机未报告会话的模型与 Effort。');
  }
  const requested = object(row.requested);
  const runtime = object(row.runtime);
  const catalog = object(row.catalog);
  const result: HarnessOptions = {
    requested: { model: modelRef(requested.model), effort: label(requested.effort) },
    runtime: { model: modelRef(runtime.model), effort: label(runtime.effort), efforts: levels(runtime.efforts) },
    locked: row.locked,
  };
  if (row.catalog !== undefined) result.catalog = Array.isArray(catalog.models) ? {
    defaultModel: modelRef(catalog.defaultModel),
    models: catalog.models.flatMap(value => {
      const row = object(value);
      const ref = modelRef(row);
      return ref ? [{ ...ref, name: label(row.name) ?? ref.id, providerName: label(row.providerName), resolvedModel: label(row.resolvedModel),
        efforts: levels(row.efforts) }] : [];
    }),
  } : null;
  return result;
}
