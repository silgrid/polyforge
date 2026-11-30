import { HttpError, record } from './http.ts';

export type ModelRef = { id: string; provider?: string };
export type Picks = { model?: ModelRef; effort?: string };
export type CatalogModel = ModelRef & { name: string; resolvedModel?: string; efforts?: string[] };
export type Catalog = { models: CatalogModel[]; defaultModel?: ModelRef };
export type RuntimeOptions = Picks & { busy?: boolean; efforts?: string[] };
export const piEfforts = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export const claudeEfforts = ['low', 'medium', 'high', 'xhigh', 'max'];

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
