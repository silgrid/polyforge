import { hostJson } from '@polyforge/ui/kit/browser';
import type { FeedbackSeed } from '@polyforge/ui/kit/browser';

export type FeedbackItem = {
  id: string; label: string; content: string; bytes?: number;
  keep?: boolean;
};
export type FeedbackDraft = {
  kind?: string; summary: string; expected?: string; error_code?: string;
  versions?: Record<string, string>; items?: FeedbackItem[];
};
export type FeedbackIssue = { title: string; url: string; rest: string };

const route = '/api/feedback';

export async function readDraft(seed: FeedbackSeed, include: readonly ('chat' | 'code')[], clientVersion?: string): Promise<FeedbackDraft> {
  const data = await hostJson(`${route}/preview`, {
    method: 'POST', body: {
      ...(seed.wi && { wi: seed.wi, profile: seed.profile }), ...(seed.step && { step: seed.step }),
      ...(seed.workspace && { workspace: seed.workspace }), ...(seed.errorCode && { errorCode: seed.errorCode }),
      ...(seed.errorText && { errorText: seed.errorText }),
      ...(clientVersion && { clientVersion }), include,
    },
  });
  const draft = data.draft as FeedbackDraft;
  return { ...draft, summary: '', expected: '', items: draft.items?.map(({ keep: _keep, ...item }) => item) };
}

export async function issueLink(draft: FeedbackDraft): Promise<FeedbackIssue> {
  return (await hostJson(`${route}/issue`, { method: 'POST', body: { draft } })).result as FeedbackIssue;
}
