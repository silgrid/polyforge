import { candidateHarnesses, candidatePicks, effortLabel, harnessEfforts, harnessFacts, isCandidateHarness, isEffort } from '@polyforge/contract';
import type { CatalogModel, HarnessPicks, ModelRef, Harness } from '@polyforge/contract';

/** A model as 设置 shows it: its catalog names, prices and context (a connection's models list, the host's catalogs). */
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

/** providerName: what a managed connection's provider key reads as, its name in 设置 (the host sets it). */
export type SettingsCatalogModel = Omit<SettingsModel, 'enabled'> & { provider?: string; providerName?: string };
export type SettingsHarnessCatalogs = Partial<Record<Harness, readonly SettingsCatalogModel[]>>;

const claudeFamilies: Record<string, string> = { opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku' };

/** Claude's dated model IDs read as the family and version: claude-sonnet-4-5-20250929 → Sonnet 4.5, claude-3-5-haiku-… → Haiku 3.5. */
export function claudeModelName(id: string): string | undefined {
  const current = /^claude-(opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id);
  if (current) return `${claudeFamilies[current[1]]} ${current[2]}${current[3] ? `.${current[3]}` : ''}`;
  const older = /^claude-(\d+)(?:-(\d{1,2}))?-(opus|sonnet|haiku)(?:-\d{8})?$/.exec(id);
  if (older) return `${claudeFamilies[older[3]]} ${older[1]}${older[2] ? `.${older[2]}` : ''}`;
}

/**
 * How a reply's model reads (the composer's model chip rule, ModelControls): its catalog name when the session's
 * catalog is already loaded — this never reads it — else Claude's family and version, else its ID. `title` names the
 * provider by its connection name when the catalog knows it.
 */
export function modelDisplay(models: readonly CatalogModel[], ref: ModelRef): { name: string; title: string } {
  const found = models.find(model => model.id === ref.id && model.provider === ref.provider) ??
    models.find(model => model.id === ref.id && !ref.provider) ?? models.find(model => model.resolvedModel === ref.id);
  const provider = ref.provider && (models.find(model => model.provider === ref.provider)?.providerName ?? ref.provider);
  return { name: found?.name ?? claudeModelName(ref.id) ?? ref.id, title: [provider, ref.id].filter(Boolean).join(' / ') };
}

/** A model connection added in 设置 › Harness sits under an internal key (`polyforge-<uuid>`) that no page shows. */
export const internalProvider = (provider: string) => /^polyforge-[0-9a-f]{8}-/.test(provider);

/**
 * A candidate's effort, split as pf splits it: the last `:` segment after the model is the effort only when it is a
 * word of the closed effort set; any other segment (`qwen3:32b`) is part of the model ID. Unlike readCandidate it takes
 * any harness prefix and keeps the text as written, since a page names whatever a chain row holds.
 */
export function candidateEffort(candidate: string) {
  const at = candidate.lastIndexOf(':');
  return at > candidate.indexOf(':') && isEffort(candidate.slice(at + 1)) ? candidate.slice(at + 1) : undefined;
}

/** A candidate's model without its effort: `pi:prov/model:high` → `pi:prov/model`; `pi:prov/qwen3:32b` stays whole. */
export const candidateModel = (candidate: string) => candidateEffort(candidate) ? candidate.slice(0, candidate.lastIndexOf(':')) : candidate;

/** A Pi provider as a page names it: a managed connection by its name (the host's providerName), else its own key. */
export const connectionName = (provider: string, providerName?: string) => providerName ?? (internalProvider(provider) ? 'Pi' : provider);

/**
 * A connected model as a chain candidate (`pi:<provider>/<id>`, `claude:<id>`), named as 设置 names it, with the efforts
 * its harness accepts from the catalog.
 */
export type ConnectedModel = { model: string; candidate: string; name: string; connection: string; efforts: readonly string[] };

/** The models the host's connections offer (its Harness catalogs): Pi's by connection or provider, then the rest. */
export function connectedModels(catalogs: SettingsHarnessCatalogs | undefined): ConnectedModel[] {
  return candidateHarnesses.flatMap(harness => (catalogs?.[harness] ?? []).flatMap(model => {
    const efforts = (model.efforts ?? []).filter(level => harnessEfforts[harness].includes(level));
    return harness !== 'pi' ? [{ model: model.id, candidate: `${harness}:${model.id}`, name: model.name || model.id,
      connection: harnessFacts[harness].displayName, efforts }]
      : model.provider ? [{ model: model.id, candidate: `pi:${model.provider}/${model.id}`, name: model.name || model.id,
        connection: connectionName(model.provider, model.providerName), efforts }] : [];
  }));
}

/** Historical and external run records may still name a retired Harness; keep its read-only label, not a candidate. */
const legacyHarnessNames: Record<string, string> = { codex: 'Codex' };

/** How a candidate reads; `listed`: the host's catalogs have its model. */
export type CandidateName = { name: string; connection?: string; effort?: string; listed: boolean };

/**
 * The one rule every page names a chain candidate by (设置, 工作流, 任务, 工单): a listed model by its name and its
 * connection's (a managed connection's is its providerName); anything else by its model's own ID, Claude Code by its
 * harness. The full candidate string is for a title, never the text.
 */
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

/** A candidate in one line: 「GLM 5.3 · gmi-sub2 · 思考 高」. */
export const candidateText = ({ name, connection, effort }: CandidateName) =>
  [name, connection, effort && `思考 ${effortLabel(effort)}`].filter(Boolean).join(' · ');

/**
 * The first candidate of the host's default chain that can start here: its Harness runs, and Pi and Antigravity list its
 * model, as the host picks a ticket butler's. Undefined without one.
 */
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
