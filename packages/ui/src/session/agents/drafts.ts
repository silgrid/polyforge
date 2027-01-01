import type { AgentDraft } from '@polyforge/contract';
import { createHeldTexts } from '@polyforge/ui/kit/browser';

export type DraftField = 'name' | 'note' | 'prompt' | 'opening' | 'messages' | 'megabytes' | `openings/${string}`;

export const openingProject = (field: DraftField) => field.startsWith('openings/') ? field.slice('openings/'.length) : undefined;

function savedText(draft: AgentDraft, field: DraftField) {
  if (field === 'messages' || field === 'megabytes') return String(draft.handover?.[field] ?? '');
  const project = openingProject(field);
  return (project === undefined ? draft[field as 'opening'] : draft.openings?.[project]) ?? '';
}

export const agentTexts = createHeldTexts(savedText, (draft, field) => Boolean(draft.problem) && field !== 'prompt');
export const agentTextUnsaved = agentTexts.anyUnsaved;
