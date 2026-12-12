import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { label, modelRef, piEfforts } from '../../../contract/src/index.ts';
import type { Catalog, CatalogModel, RuntimeOptions } from '../../../contract/src/index.ts';
import { record } from '../../../../apps/workstation/service/http.ts';

type PiCatalogModel = Pick<CatalogModel, 'id' | 'name' | 'providerName' | 'efforts'> & {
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

const piDefaultReserve = 16_384;

// undefined: no such file; null: a file that cannot be read as a JSON object.
async function piSettings(path: string): Promise<Record<string, unknown> | null | undefined> {
  try { return record(JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''))) ?? null; }
  catch (error) { return record(error)?.code === 'ENOENT' ? undefined : null; }
}

/**
 * Whether the project's `.pi/settings.json` may change Pi's compaction: it has compaction settings of its own, or it
 * cannot be read. Pi applies them only to a trusted project, and the service does not repeat Pi's trust rule, so
 * then neither the switch nor the threshold is known.
 */
export async function piProjectCompaction(cwd: string): Promise<boolean> {
  const project = await piSettings(join(cwd, '.pi', 'settings.json'));
  return project === null || project?.compaction !== undefined;
}

/**
 * The tokens Pi keeps free before it compacts automatically (it compacts above the window minus this reserve):
 * `compaction.modelOverrides["provider/id"]`, then `compaction.reserveTokens`, then Pi's 16384, from the global
 * settings.json. Unknown when that file cannot be read.
 */
export async function piReserveTokens(agentDir: string, model: { provider: string; id: string }): Promise<number | undefined> {
  const global = await piSettings(join(agentDir, 'settings.json'));
  if (global === null) return;
  const compaction = record(global?.compaction);
  const reserve = record(record(compaction?.modelOverrides)?.[`${model.provider}/${model.id}`])?.reserveTokens ??
    compaction?.reserveTokens ?? piDefaultReserve;
  return typeof reserve === 'number' && Number.isSafeInteger(reserve) && reserve >= 0 ? reserve : undefined;
}

export function piRuntimeOptions(value: unknown): RuntimeOptions {
  const state = record(value);
  const model = modelRef(state?.model, true);
  const effort = label(state?.thinkingLevel);
  return { model, effort, busy: state?.isStreaming === true || state?.isCompacting === true };
}
