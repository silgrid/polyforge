import { HttpError, record } from './http.ts';

export type ModelRef = { id: string; provider?: string };
export type Picks = { model?: ModelRef; effort?: string };
/** providerName: what the provider reads as on a page (providerLabel), set only where it differs from the provider. */
export type CatalogModel = ModelRef & { name: string; providerName?: string; resolvedModel?: string; efforts?: string[] };
export type Catalog = { models: CatalogModel[]; defaultModel?: ModelRef };
export type RuntimeOptions = Picks & { busy?: boolean; efforts?: string[] };
export const piEfforts = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export const claudeEfforts = ['low', 'medium', 'high', 'xhigh', 'max'];
/** The Pi provider key of a connection added in 设置 → Harness (model-connections.ts): internal, never shown. */
export const managedPiProvider = /^polyforge-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * The name a managed connection's provider key reads as: the connection's name in 设置 (names: key → name), or
 * 第三方网关 when that name cannot be read. Pi's own providers (fixture, openai, …) read as they are: undefined.
 */
export function providerLabel(provider: string | undefined, names: ReadonlyMap<string, string>): string | undefined {
  return provider && managedPiProvider.test(provider) ? names.get(provider) || '第三方网关' : undefined;
}

/** The catalog with each managed connection's models carrying their connection's name (providerName). */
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

export function modelRef(value: unknown, pi: boolean): ModelRef | undefined {
  const row = record(value);
  const id = label(row?.id);
  if (!id || id.startsWith('-')) return;
  if (!pi) return row?.provider === undefined ? { id } : undefined;
  const provider = label(row?.provider);
  if (provider) return { id, provider };
}

export function sameModel(a: ModelRef | undefined, b: ModelRef | undefined): boolean {
  return a?.id === b?.id && a?.provider === b?.provider;
}

export function catalogModel(catalog: Catalog | null, model: ModelRef | undefined): CatalogModel | undefined {
  return catalog?.models.find(row => sameModel(row, model)) ??
    catalog?.models.find(row => row.resolvedModel && row.resolvedModel === model?.id);
}

export function readPicks(value: unknown, pi: boolean): Picks | undefined {
  const row = record(value);
  if (!row || Object.keys(row).some(key => key !== 'model' && key !== 'effort')) return;
  const model = row.model === undefined ? undefined : modelRef(row.model, pi);
  const effort = row.effort;
  if (row.model !== undefined && !model) return;
  if (effort !== undefined && (typeof effort !== 'string' || !(pi ? piEfforts : claudeEfforts).includes(effort))) return;
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

export function selection(value: unknown, pi: boolean): Picks {
  const picks = readPicks(value, pi);
  if (!picks || Boolean(picks.model) === Boolean(picks.effort)) {
    throw new HttpError(400, '请选择一个有效的模型或 Effort。', { accepted: false });
  }
  return picks;
}
