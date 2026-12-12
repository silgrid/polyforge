import { issue, preview } from './verbs/feedback/ops.ts';
import type { IssueResult, PreviewInput } from './verbs/feedback/ops.ts';
import type { Draft } from './feedback/index.ts';
import { item as draftItem } from './feedback/index.ts';
import type { CliContext, OpContext } from '@polyforge/pf-cli/kernel';
import { cellOutOfScope, cellsOf, isProfile, scopePairs, scopeUnavailable, workspaceParam } from '../../../apps/workstation/service/data-scope.ts';
import { HttpError, json, readJson, record, refused, writeError } from '../../../apps/workstation/service/http.ts';
import type { Data } from '../../../apps/workstation/service/http.ts';
import { pfHttpError, PfRefusal, settled } from '../../../apps/workstation/service/station-pf.ts';
import type { Pf } from '../../../apps/workstation/service/station-pf.ts';
import type { RouteHandler, WorkspaceScope } from '../../../apps/workstation/service/workspace-index.ts';

// 反馈 (the page's FeedbackDialog): POST /api/feedback/preview builds the draft the user reviews, POST
// /api/feedback/issue answers the reviewed one's prefilled GitHub issue link, which the page opens; the user submits
// it on GitHub. Each is `pf feedback` in process, so the page, the routing skill and the CLI check and shape a report
// one way. The station sends nothing. The page adds two items pf cannot
// gather itself — the error a card shows and, when the user ticks it, the session's recent conversation — as draft
// items cut to pf's bounds.
//
// Reach: the host login only; a step or task agent holds none, and pf refuses `pf feedback` inside a step anyway.

const previewTimeout = 20_000;
const issueTimeout = 10_000;
const workItemRef = /^(?:wi_[A-Za-z0-9]{1,64}|[A-Za-z0-9][A-Za-z0-9_.-]{0,127}#[0-9]{1,19})$/;
const stepId = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const errorCode = /^[A-Z][A-Z0-9]{0,15}-[0-9A-Z_]{1,32}$/;
// A draft at GitHub's 64 K-character issue body, every character up to 4 UTF-8 bytes, with room for JSON.
const bodyLimit = 512 * 1024;
const maxText = 256 * 1024;

const previewFailed = '无法生成反馈预览。';
const issueFailed = '无法生成 GitHub 链接。';

/** What the route calls of pf: the `pf feedback` functions (a spec swaps in its own). */
export type FeedbackOps = {
  preview(ctx: OpContext | null, cli: CliContext, input: PreviewInput, unreachable: Error | null): Promise<Draft>;
  issue(cli: CliContext, draft: Draft): Promise<IssueResult>;
};

export const pfFeedbackOps: FeedbackOps = {
  preview: (ctx, cli, input, unreachable) => preview(ctx, ctx ? cli.cfg.daemon.containerEngine : '', input, cli.env, cli.cwd, unreachable),
  issue: async (_cli, draft) => issue(draft),
};

function text(value: unknown, max: number): string | undefined {
  if (value === undefined || value === null || value === '') return;
  if (typeof value !== 'string' || value.length > max || !value.isWellFormed()) throw refused(400, '反馈参数无效。');
  return value;
}

/** The preview body: what the entry knows (a work item and its step, an error card's code and words, a session's workspace). */
function previewInput(body: Data) {
  const keys = ['wi', 'profile', 'workspace', 'step', 'include', 'errorCode', 'errorText', 'chatText', 'clientVersion'];
  if (Object.keys(body).some(key => !keys.includes(key))) throw refused(400, '反馈参数无效。');
  const wi = text(body.wi, 200);
  const step = text(body.step, 64);
  const code = text(body.errorCode, 64);
  const include = body.include ?? [];
  if ((wi && !workItemRef.test(wi)) || (step && !stepId.test(step)) || (code && !errorCode.test(code))
    || !Array.isArray(include) || include.some(value => value !== 'chat' && value !== 'code')) throw refused(400, '反馈参数无效。');
  if (wi && !isProfile(body.profile)) throw refused(400, 'AIHub 名称无效。');
  return {
    wi, step, code, include: [...new Set(include as string[])], profile: wi ? body.profile as string : undefined,
    workspace: workspaceParam(body.workspace ?? undefined),
    errorText: text(body.errorText, maxText), chatText: text(body.chatText, maxText), clientVersion: text(body.clientVersion, 64),
  };
}

export function createFeedbackRoute({ pf, cwd: root, scope, ops = pfFeedbackOps }: {
  pf: Pf; cwd: string; scope: WorkspaceScope; ops?: FeedbackOps;
}): RouteHandler {
  /** The directory a preview runs in: a work item's Cell's workspace, a session's registered workspace, else the root. */
  async function placeOf(input: ReturnType<typeof previewInput>, verify: () => void): Promise<{ profile: string; cwd: string }> {
    if (!input.wi && !input.workspace) return { profile: '', cwd: root };
    const pairs = await scopePairs(scope, input.workspace);
    verify();
    if (!pairs) throw refused(503, scopeUnavailable);
    if (!input.wi) {
      if (!pairs.length) throw refused(403, cellOutOfScope);
      return { profile: pairs[0].profile, cwd: input.workspace! };
    }
    const cell = cellsOf(pairs).find(candidate => candidate.profile === input.profile);
    if (!cell) throw refused(403, cellOutOfScope);
    return { profile: cell.profile, cwd: input.workspace ?? cell.cwd };
  }

  async function draftFor(input: ReturnType<typeof previewInput>, verify: () => void): Promise<Draft> {
    const at = await placeOf(input, verify);
    // pf's own --include chat is a step agent's conversation: only for a work item; a session's comes from the page.
    const asked: PreviewInput = {
      wi: input.wi ?? '', step: input.step ?? '', include: input.include.filter(value => value === 'code' || input.wi), logs: [],
      errorCode: input.code ?? '', kind: 'bug', clientVersion: input.clientVersion ?? '',
    };
    let draft = await settled(pf.cell('feedback preview', at, (ctx, cli) => ops.preview(ctx, cli, asked, null), { timeoutMs: previewTimeout }));
    // Without a work item the draft still has the versions and the system when the Cell cannot be reached.
    if (draft instanceof PfRefusal && !input.wi) {
      const unreachable = new Error(draft.detail);
      draft = await settled(pf.local('feedback preview', { cwd: at.cwd }, cli => ops.preview(null, cli, asked, unreachable), { timeoutMs: previewTimeout }));
    }
    if (draft instanceof PfRefusal) throw pfHttpError(draft, previewFailed, { extra: { detail: draft.detail } });
    const items = [...draft.items ?? []];
    if (input.errorText) items.unshift(draftItem('error', 'Error shown', input.errorText));
    if (input.chatText && input.include.includes('chat') && !input.wi) items.push(draftItem('chat', 'Session conversation', input.chatText));
    return { ...draft, items };
  }

  return async (req, res, url, { verify }) => {
    const route = /^\/api\/feedback\/(preview|issue)$/.exec(url.pathname);
    if (!route) return false;
    const action = route[1];
    if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
    let answer: Data;
    try {
      verify();
      if ([...url.searchParams.keys()].length) throw new HttpError(400, '查询参数无效。');
      const body = await readJson(req, bodyLimit);
      verify();
      if (action === 'preview') {
        answer = { draft: await draftFor(previewInput(body), verify) as unknown as Data };
      } else {
        const draft = record(body.draft);
        if (!draft || Object.keys(body).some(key => key !== 'draft')) throw refused(400, '反馈参数无效。');
        const result = await settled(pf.local('feedback issue', { cwd: root }, cli => ops.issue(cli, draft as unknown as Draft),
          { timeoutMs: issueTimeout }));
        if (result instanceof PfRefusal) throw pfHttpError(result, issueFailed, { extra: { detail: result.detail } });
        answer = { result: result as unknown as Data };
      }
    } catch (error) { throw writeError(error); }
    json(res, 200, answer);
    return true;
  };
}
