// The page's side of /api/feedback/* (packages/host/src/feedback.ts, which runs pf feedback in process). The Bundle
// ships only the service directory, so these shapes are kept in step with pf feedback's JSON by hand and by
// desktop/test/feedback.spec.ts, which runs the dialog against the real route.
import { hostJson } from '@polyforge/ui/kit/browser';
import type { FeedbackSeed } from '@polyforge/ui/kit/browser';

export type FeedbackItem = { id: string; label: string; content: string; bytes?: number; keep?: boolean };
export type FeedbackDraft = {
  kind?: string; summary: string; expected?: string; error_code?: string;
  versions?: Record<string, string>; items?: FeedbackItem[];
};
/** The prefilled GitHub issue: `rest` is the body's part the link could not carry, "" when none. */
export type FeedbackIssue = { title: string; url: string; rest: string };

const route = '/api/feedback';

export async function readDraft(seed: FeedbackSeed, include: readonly ('chat' | 'code')[], clientVersion?: string): Promise<FeedbackDraft> {
  const chatText = include.includes('chat') && !seed.wi ? seed.chat?.() : undefined;
  const data = await hostJson(`${route}/preview`, {
    method: 'POST', body: {
      ...(seed.wi && { wi: seed.wi, profile: seed.profile }), ...(seed.step && { step: seed.step }),
      ...(seed.workspace && { workspace: seed.workspace }), ...(seed.errorCode && { errorCode: seed.errorCode }),
      ...(seed.errorText && { errorText: seed.errorText }), ...(chatText && { chatText }),
      ...(clientVersion && { clientVersion }), include,
    },
  });
  // The dialog asks what happened and what was expected itself: the draft starts both empty.
  return { ...data.draft as FeedbackDraft, summary: '', expected: '' };
}

export async function issueLink(draft: FeedbackDraft): Promise<FeedbackIssue> {
  return (await hostJson(`${route}/issue`, { method: 'POST', body: { draft } })).result as FeedbackIssue;
}
