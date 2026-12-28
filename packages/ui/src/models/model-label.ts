import { candidateHarnesses, candidatePicks, effortLabel, harnessEfforts, harnessFacts, isCandidateHarness, isEffort } from '@polyforge/contract';
import type { CatalogModel, HarnessPicks, ModelRef, Harness } from '@polyforge/contract';

export type SettingsModel = {
  id: string;
  name: string;
  enabled?: boolean;
  contextTokens?: number;
  imageInput?: boolean;
  inputPrice?: number;
  outputPrice?: number;
  efforts?: readonly string[];
  reasoning?: boolean;
};

export type SettingsCatalogModel = Omit<SettingsModel, 'enabled'> & { provider?: string; providerName?: string };
export type SettingsHarnessCatalogs = Partial<Record<Harness, readonly SettingsCatalogModel[]>>;

const claudeFamilies: Record<string, string> = { opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku' };

export function claudeModelName(id: string): string | undefined {
  const current = /^claude-(opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id);
  if (current) return `${claudeFamilies[current[1]]} ${current[2]}${current[3] ? `.${current[3]}` : ''}`;
  const older = /^claude-(\d+)(?:-(\d{1,2}))?-(opus|sonnet|haiku)(?:-\d{8})?$/.exec(id);
  if (older) return `${claudeFamilies[older[3]]} ${older[1]}${older[2] ? `.${older[2]}` : ''}`;
}

export function modelDisplay(models: readonly CatalogModel[], ref: ModelRef): { name: string; title: string } {
  const found = models.find(model => model.id === ref.id && model.provider === ref.provider) ??
    models.find(model => model.id === ref.id && !ref.provider) ?? models.find(model => model.resolvedModel === ref.id);
  const provider = ref.provider && (models.find(model => model.provider === ref.provider)?.providerName ?? ref.provider);
  return { name: found?.name ?? claudeModelName(ref.id) ?? ref.id, title: [provider, ref.id].filter(Boolean).join(' / ') };
}

export const internalProvider = (provider: string) => /^polyforge-[0-9a-f]{8}-/.test(provider);

/** As pf splits it: the last `:` segment is the effort only when it is a known one (`qwen3:32b` is a model ID). */
export function candidateEffort(candidate: string) {
  const at = candidate.lastIndexOf(':');
  return at > candidate.indexOf(':') && isEffort(candidate.slice(at + 1)) ? candidate.slice(at + 1) : undefined;
}

export const candidateModel = (candidate: string) => candidateEffort(candidate) ? candidate.slice(0, candidate.lastIndexOf(':')) : candidate;

export const connectionName = (provider: string, providerName?: string) => providerName ?? (internalProvider(provider) ? 'Pi' : provider);

export type ConnectedModel = { model: string; candidate: string; name: string; connection: string; efforts: readonly string[] };

export function connectedModels(catalogs: SettingsHarnessCatalogs | undefined): ConnectedModel[] {
  return candidateHarnesses.flatMap(harness => (catalogs?.[harness] ?? []).flatMap(model => {
    const efforts = (model.efforts ?? []).filter(level => harnessEfforts[harness].includes(level));
    return harness !== 'pi' ? [{ model: model.id, candidate: `${harness}:${model.id}`, name: model.name || model.id,
      connection: harnessFacts[harness].displayName, efforts }]
      : model.provider ? [{ model: model.id, candidate: `pi:${model.provider}/${model.id}`, name: model.name || model.id,
        connection: connectionName(model.provider, model.providerName), efforts }] : [];
  }));
}

const legacyHarnessNames: Record<string, string> = { codex: 'Codex' };

export type CandidateName = { name: string; connection?: string; effort?: string; listed: boolean };

export function candidateName(candidate: string, catalogs?: SettingsHarnessCatalogs): CandidateName {
  const effort = candidateEffort(candidate);
  const model = candidateModel(candidate);
  const listed = connectedModels(catalogs).find(row => row.candidate === model);
  const harness = model.slice(0, model.indexOf(':'));
  const displayName = isCandidateHarness(harness) ? harnessFacts[harness].displayName : legacyHarnessNames[harness];
  const own = harness === 'pi' || displayName ? model.slice(harness.length + 1) : model;
  const slash = own.indexOf('/');
  const id = slash > 0 && (harness === 'pi' || internalProvider(own.slice(0, slash))) ? own.slice(slash + 1) : own;
  const connection = listed?.connection ?? (harness !== 'pi' ? displayName : undefined);
  return { name: listed?.name ?? id, ...(connection ? { connection } : {}), ...(effort ? { effort } : {}), listed: Boolean(listed) };
}

export const candidateText = ({ name, connection, effort }: CandidateName) =>
  [name, connection, effort && `思考 ${effortLabel(effort)}`].filter(Boolean).join(' · ');

export function firstUsable(chain: readonly string[], blocked: (harness: Harness) => boolean, catalogs: SettingsHarnessCatalogs | undefined):
  { harness: Harness; requested: HarnessPicks } | undefined {
  for (const candidate of chain) {
    const pick = candidatePicks(candidate);
    const model = pick?.requested.model;
    if (!pick || !model || blocked(pick.harness)) continue;
    const listed = pick.harness === 'claude' ? undefined : catalogs?.[pick.harness];
    if (listed && !listed.some(row => row.id === model.id && (!model.provider || row.provider === model.provider))) continue;
    return { harness: pick.harness, requested: pick.requested };
  }
}
