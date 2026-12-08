import { feedbackDir, list, preview, resolveEndpoint, send } from '@polyforge/pf-cli/verbs/feedback';
import type { ListResult, PreviewInput, SendResult } from '@polyforge/pf-cli/verbs/feedback';
import type { Draft, Fetch } from '@polyforge/pf-core/feedback';
import { item as draftItem } from '@polyforge/pf-core/feedback';
import type { CliContext, OpContext } from '@polyforge/pf-cli/kernel';
import { cellOutOfScope, cellsOf, isProfile, scopePairs, scopeUnavailable, workspaceParam } from './data-scope.ts';
import { HttpError, json, readJson, record, refused, writeError } from './http.ts';
import type { Data } from './http.ts';
import { pfHttpError, PfRefusal, settled } from './station-pf.ts';
import type { Pf } from './station-pf.ts';
import type { RouteHandler, WorkspaceScope } from './workspace-index.ts';

// 反馈 (the page's FeedbackDialog): POST /api/feedback/preview builds the draft the user reviews, POST
// /api/feedback/send sends the reviewed one, GET /api/feedback/list is 「我的反馈」. Each is `pf feedback` in process,
// so the page, the routing skill and the CLI share one outbox and one install key. The page adds two items pf cannot
// gather itself — the error a card shows and, when the user ticks it, the session's recent conversation — as draft
// items cut to pf's bounds.
//
// Reach: the host login only; a step or task agent holds none, and pf refuses `pf feedback` inside a step anyway.

const previewTimeout = 20_000;
const sendTimeout = 30_000;
const listTimeout = 15_000;
const workItemRef = /^(?:wi_[A-Za-z0-9]{1,64}|[A-Za-z0-9][A-Za-z0-9_.-]{0,127}#[0-9]{1,19})$/;
const stepId = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const errorCode = /^[A-Z][A-Z0-9]{0,15}-[0-9A-Z_]{1,32}$/;
// A screenshot of 1 MB as base64 and a draft at the intake's 256 KB, with room for JSON.
const bodyLimit = 2 * 1024 * 1024;
const maxText = 256 * 1024;

const previewFailed = '无法生成反馈预览。';
const sendFailed = '反馈没有发出。';
const listFailed = '无法读取我的反馈。';

/** What the route calls of pf: the `pf feedback` functions (a spec swaps in its own). */
export type FeedbackOps = {
  preview(ctx: OpContext | null, cli: CliContext, input: PreviewInput, unreachable: Error | null): Promise<Draft>;
  send(cli: CliContext, draft: Draft, screenshot: Uint8Array | null): Promise<SendResult>;
  list(cli: CliContext): Promise<ListResult>;
};

const fetchFn: Fetch = (url, init) => fetch(url, { ...init, body: init.body?.slice() });

export const pfFeedbackOps: FeedbackOps = {
  preview: (ctx, cli, input, unreachable) => preview(ctx, ctx ? cli.cfg.daemon.containerEngine : '', input, cli.env, cli.cwd, unreachable),
  send: (cli, draft, screenshot) => send(feedbackDir(cli.env), draft, { endpoint: resolveEndpoint('', cli.env), screenshot, fetch: fetchFn, now: cli.now }),
  list: cli => list(feedbackDir(cli.env), { fetch: fetchFn }),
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

function screenshotOf(value: unknown): Uint8Array | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw refused(400, '截图无效。');
  return Buffer.from(value, 'base64');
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
    const route = /^\/api\/feedback\/(preview|send|list)$/.exec(url.pathname);
    if (!route) return false;
    const action = route[1];
    if (action === 'list') {
      if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
      if ([...url.searchParams.keys()].length) throw new HttpError(400, '查询参数无效。');
      verify();
      const result = await settled(pf.local('feedback list', { cwd: root }, cli => ops.list(cli), { timeoutMs: listTimeout }));
      verify();
      if (result instanceof PfRefusal) throw pfHttpError(result, listFailed, { extra: { detail: result.detail } });
      json(res, 200, { reports: result.reports as unknown as Data[], unreachable: result.unreachable });
      return true;
    }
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
        if (!draft || Object.keys(body).some(key => key !== 'draft' && key !== 'screenshot')) throw refused(400, '反馈参数无效。');
        const screenshot = screenshotOf(body.screenshot);
        const result = await settled(pf.local('feedback send', { cwd: root }, cli => ops.send(cli, draft as unknown as Draft, screenshot),
          { timeoutMs: sendTimeout }));
        if (result instanceof PfRefusal) throw pfHttpError(result, sendFailed, { write: true, extra: { detail: result.detail } });
        answer = { result: result as unknown as Data };
      }
    } catch (error) { throw writeError(error); }
    json(res, 200, answer);
    return true;
  };
}
