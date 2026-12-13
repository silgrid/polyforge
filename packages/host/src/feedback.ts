import { object as record, type Principal } from '@polyforge/contract';
import { PfError } from '@polyforge/kernel';
import { cellOutOfScope, cellsOf, isProfile, scopePairs, scopeUnavailable, workspaceParam, type WorkspaceScope } from '../../workspace/src/index.ts';
import type { IssueResult, PreviewInput } from './verbs/feedback/ops.ts';
import { item as draftItem, type Draft } from './feedback/index.ts';

type Data = Record<string, unknown>;
type Input = { body: Data; verify(): void };
export type FeedbackOps = {
  preview(at: { profile: string; cwd: string }, input: PreviewInput): Promise<Draft>;
  issue(draft: Draft): Promise<IssueResult>;
};

const workItemRef = /^(?:wi_[A-Za-z0-9]{1,64}|[A-Za-z0-9][A-Za-z0-9_.-]{0,127}#[0-9]{1,19})$/;
const stepId = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const errorCode = /^[A-Z][A-Z0-9]{0,15}-[0-9A-Z_]{1,32}$/;
const maxText = 256 * 1024;

function invalid(): never {
  throw new PfError('HTTP-400', '反馈参数无效。');
}

function text(value: unknown, max: number): string | undefined {
  if (value === undefined || value === null || value === '') return;
  if (typeof value !== 'string' || value.length > max || !value.isWellFormed()) invalid();
  return value;
}

function previewInput(body: Data) {
  const keys = ['wi', 'profile', 'workspace', 'step', 'include', 'errorCode', 'errorText', 'chatText', 'clientVersion'];
  if (Object.keys(body).some(key => !keys.includes(key))) invalid();
  const wi = text(body.wi, 200);
  const step = text(body.step, 64);
  const code = text(body.errorCode, 64);
  const include = body.include ?? [];
  if ((wi && !workItemRef.test(wi)) || (step && !stepId.test(step)) || (code && !errorCode.test(code))
    || !Array.isArray(include) || include.some(value => value !== 'chat' && value !== 'code')) invalid();
  if (wi && !isProfile(body.profile)) throw new PfError('HTTP-400', 'AIHub 名称无效。');
  return {
    wi, step, code, include: [...new Set(include as string[])], profile: wi ? body.profile as string : undefined,
    workspace: workspaceParam(body.workspace ?? undefined),
    errorText: text(body.errorText, maxText), chatText: text(body.chatText, maxText), clientVersion: text(body.clientVersion, 64),
  };
}

export function createFeedback(root: string, scope: WorkspaceScope, ops: FeedbackOps) {
  async function placeOf(input: ReturnType<typeof previewInput>, verify: () => void) {
    if (!input.wi && !input.workspace) return { profile: '', cwd: root };
    const pairs = await scopePairs(scope, input.workspace);
    verify();
    if (!pairs) throw new PfError('HTTP-503', scopeUnavailable);
    const cell = cellsOf(pairs).find(candidate => !input.wi || candidate.profile === input.profile);
    if (!cell) throw new PfError('HTTP-403', cellOutOfScope);
    return { profile: cell.profile, cwd: input.workspace ?? cell.cwd };
  }

  async function preview(_principal: Principal, { body, verify }: Input, _signal: AbortSignal) {
    const input = previewInput(body);
    const at = await placeOf(input, verify);
    // Only a work item's conversation comes from pf; session chat is supplied by the page.
    const draft = await ops.preview(at, {
      wi: input.wi ?? '', step: input.step ?? '', include: input.include.filter(value => value === 'code' || input.wi), logs: [],
      errorCode: input.code ?? '', kind: 'bug', clientVersion: input.clientVersion ?? '',
    });
    const items = [...draft.items ?? []];
    if (input.errorText) items.unshift(draftItem('error', 'Error shown', input.errorText));
    if (input.chatText && input.include.includes('chat') && !input.wi) items.push(draftItem('chat', 'Session conversation', input.chatText));
    return { draft: { ...draft, items } };
  }

  async function issue(_principal: Principal, { body }: Input, _signal: AbortSignal) {
    const draft = record(body.draft);
    if (!draft || Object.keys(body).some(key => key !== 'draft')) invalid();
    return { result: await ops.issue(draft as unknown as Draft) };
  }
  return { preview, issue };
}
