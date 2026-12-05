import { record } from './wire.ts';

export type ModelRef = { id: string; provider?: string };
export type HarnessPicks = { model?: ModelRef; effort?: string };
/** providerName: what a managed connection's provider key (polyforge-<uuid>) reads as, its name in 设置. */
export type CatalogModel = ModelRef & { name: string; providerName?: string; resolvedModel?: string; efforts?: string[] };
export type HarnessOptions = {
  requested: HarnessPicks;
  runtime: HarnessPicks & { efforts?: string[] };
  locked: boolean;
  catalog?: { models: CatalogModel[]; defaultModel?: ModelRef } | null;
};

/** A thinking level's name on every page (CU2: one list; minimal is 最低); a level not listed reads as itself. */
const effortNames = new Map(Object.entries({ off: '关闭', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高' }));
export const effortLabel = (level: string) => effortNames.get(level) ?? level;

export const sameModel = (a?: ModelRef, b?: ModelRef) => a?.id === b?.id && a?.provider === b?.provider;
const text = (value: unknown) => typeof value === 'string' && value.trim() && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value)
  ? value : undefined;
const levels = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => Boolean(text(item))) : undefined;

function modelRef(value: unknown): ModelRef | undefined {
  const row = record(value);
  const id = text(row.id);
  if (!id || id.startsWith('-')) return;
  if (row.provider === undefined) return { id };
  const provider = text(row.provider);
  if (provider) return { id, provider };
}

export function harnessChange(value: unknown): HarnessPicks | undefined {
  const row = record(value);
  if (row.model !== undefined && row.effort === undefined) {
    const model = modelRef(row.model);
    if (model) return { model };
  }
  if (row.model === undefined && /^[a-z]{1,16}$/.test(text(row.effort) ?? '')) return { effort: text(row.effort) };
}

export function parseHarnessOptions(value: unknown): HarnessOptions {
  const row = record(value);
  if (typeof row.locked !== 'boolean' || !row.requested || !row.runtime) {
    throw new Error('主机未报告会话的模型与 Effort。');
  }
  const requested = record(row.requested);
  const runtime = record(row.runtime);
  const catalog = record(row.catalog);
  const result: HarnessOptions = {
    requested: { model: modelRef(requested.model), effort: text(requested.effort) },
    runtime: { model: modelRef(runtime.model), effort: text(runtime.effort), efforts: levels(runtime.efforts) },
    locked: row.locked,
  };
  if (row.catalog !== undefined) result.catalog = Array.isArray(catalog.models) ? {
    defaultModel: modelRef(catalog.defaultModel),
    models: catalog.models.flatMap(value => {
      const row = record(value);
      const ref = modelRef(row);
      return ref ? [{ ...ref, name: text(row.name) ?? ref.id, providerName: text(row.providerName), resolvedModel: text(row.resolvedModel),
        efforts: levels(row.efforts) }] : [];
    }),
  } : null;
  return result;
}
