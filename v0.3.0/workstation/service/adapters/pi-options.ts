import { label, modelRef, piEfforts } from '../harness-options.ts';
import type { Catalog, CatalogModel, RuntimeOptions } from '../harness-options.ts';
import { record } from '../http.ts';

type PiCatalogModel = Pick<CatalogModel, 'id' | 'name' | 'efforts'> & {
  provider: string;
  reasoning?: boolean;
  contextTokens?: number;
  imageInput?: boolean;
  inputPrice?: number;
  outputPrice?: number;
};
type PiCatalog = Pick<Catalog, 'defaultModel'> & { models: PiCatalogModel[] };

function price(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

// Same model metadata and level ordering used by Pi's getSupportedThinkingLevels.
function modelEfforts(row: Record<string, unknown>): string[] | undefined {
  if (row.reasoning === false) return ['off'];
  if (row.reasoning !== true) return;
  const map = record(row.thinkingLevelMap);
  return piEfforts.filter(level => map?.[level] !== null &&
    (level !== 'xhigh' && level !== 'max' || typeof map?.[level] === 'string'));
}

export function piCatalog(result: { models: unknown; state: unknown } | undefined): PiCatalog | null {
  if (!Array.isArray(result?.models)) return null;
  const models: PiCatalogModel[] = [];
  const seen = new Set<string>();
  for (const value of result.models as unknown[]) {
    const row = record(value);
    const model = modelRef(row, true);
    if (!row || !model?.provider) continue;
    const key = JSON.stringify([model.provider, model.id]);
    if (seen.has(key)) continue;
    seen.add(key);
    const reasoning = typeof row.reasoning === 'boolean' ? row.reasoning : undefined;
    const efforts = modelEfforts(row);
    const { contextWindow, input } = row;
    const imageInput = Array.isArray(input) && input.every(value => label(value)) ? input.includes('image') : undefined;
    const cost = record(row.cost);
    const inputPrice = price(cost?.input);
    const outputPrice = price(cost?.output);
    models.push({
      id: model.id, provider: model.provider, name: label(row.name) ?? model.id,
      ...(reasoning === undefined ? {} : { reasoning }),
      ...(efforts === undefined ? {} : { efforts }),
      ...(typeof contextWindow === 'number' && Number.isSafeInteger(contextWindow) && contextWindow >= 0 ? { contextTokens: contextWindow } : {}),
      ...(imageInput === undefined ? {} : { imageInput }),
      ...(inputPrice === undefined ? {} : { inputPrice }),
      ...(outputPrice === undefined ? {} : { outputPrice }),
    });
  }
  return { models, defaultModel: modelRef(record(result.state)?.model, true) };
}

export function piRuntimeOptions(value: unknown): RuntimeOptions {
  const state = record(value);
  const model = modelRef(state?.model, true);
  const effort = label(state?.thinkingLevel);
  return { model, effort, busy: state?.isStreaming === true || state?.isCompacting === true };
}
