import type { CatalogModel, ModelRef } from '../shared/harness-options.ts';

const claudeFamilies: Record<string, string> = { opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku' };

/** Claude's dated model IDs read as the family and version: claude-sonnet-4-5-20250929 → Sonnet 4.5, claude-3-5-haiku-… → Haiku 3.5. */
export function claudeModelName(id: string): string | undefined {
  const current = /^claude-(opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id);
  if (current) return `${claudeFamilies[current[1]]} ${current[2]}${current[3] ? `.${current[3]}` : ''}`;
  const older = /^claude-(\d+)(?:-(\d{1,2}))?-(opus|sonnet|haiku)(?:-\d{8})?$/.exec(id);
  if (older) return `${claudeFamilies[older[3]]} ${older[1]}${older[2] ? `.${older[2]}` : ''}`;
}

/**
 * How a reply's model reads (the composer's model chip rule, SessionModelControls): its catalog name when the session's
 * catalog is already loaded — this never reads it — else Claude's family and version, else its ID. `title` names the
 * provider by its connection name when the catalog knows it.
 */
export function modelDisplay(models: readonly CatalogModel[], ref: ModelRef): { name: string; title: string } {
  const found = models.find(model => model.id === ref.id && model.provider === ref.provider) ??
    models.find(model => model.id === ref.id && !ref.provider) ?? models.find(model => model.resolvedModel === ref.id);
  const provider = ref.provider && (models.find(model => model.provider === ref.provider)?.providerName ?? ref.provider);
  return { name: found?.name ?? claudeModelName(ref.id) ?? ref.id, title: [provider, ref.id].filter(Boolean).join(' / ') };
}
