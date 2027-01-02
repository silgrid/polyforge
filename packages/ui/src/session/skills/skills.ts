import type { SkillChange, SkillDraft, SkillsReply, SkillText, Versions } from '@polyforge/contract';
import { topics } from '@polyforge/events';
import { createDraftStore, createHeldTexts, hostJson, useDraftStore } from '@polyforge/ui/kit/browser';

export type { SkillText };
export type SkillDraftField = 'name' | 'slug' | 'when' | 'text';
export type ChangeSkill = ReturnType<typeof useSkills>['change'];

const path = '/api/settings/skills';
const none: SkillsReply = { skills: [], drafts: [] };

export const skillTexts = createHeldTexts<SkillDraft, SkillDraftField>(
  (draft, field) => draft[field] ?? '',
  (draft, field) => Boolean(draft.problem) && field !== 'text',
);
export const skillTextUnsaved = skillTexts.anyUnsaved;

const store = createDraftStore<SkillsReply, SkillChange>({
  none,
  read: () => hostJson(path, { timeoutMs: 25_000 }) as Promise<SkillsReply>,
  change: input => hostJson(path, { method: 'POST', body: input }) as Promise<SkillsReply>,
  rows: ({ skills }) => skills,
  shown: ({ drafts }) => skillTexts.dropReplaced(drafts),
});

export function useSkills() {
  const { reply, ...rest } = useDraftStore(store, store.snapshot(), topics.library('skill'));
  return { ...reply, ...rest };
}

export const readVersions = (id: string, signal?: AbortSignal) =>
  hostJson(`${path}/${encodeURIComponent(id)}/versions`, { signal }) as Promise<Versions<SkillText>>;
