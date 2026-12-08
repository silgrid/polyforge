// The page's side of /api/feedback/* (workstation/service/feedback.ts, which runs pf feedback in process). The Bundle
// ships only the service directory, so these shapes are kept in step with pf feedback's JSON by hand and by
// client/test/feedback.spec.ts, which runs the dialog against the real route.
import { fetchWithLogin } from '../host-login.ts';
import { object } from '../../shared/wire.ts';
import type { FeedbackSeed } from './context.ts';

export type FeedbackItem = { id: string; label: string; content: string; bytes?: number; keep?: boolean };
export type FeedbackDraft = {
  kind?: string; summary: string; expected?: string; error_code?: string;
  versions?: Record<string, string>; items?: FeedbackItem[];
};
export type FeedbackSent = { id: string; state: 'sent' | 'queued' | 'rejected' | string; endpoint: string; work_item_slug?: string; merged?: boolean; error?: string };
export type FeedbackRow = {
  id: string; created_at: string; summary: string; state: string;
  work_item_slug?: string; fixed_in?: string; reason?: string; error?: string; next_at?: string;
};
export type FeedbackList = { reports: FeedbackRow[]; unreachable: string[] };

/** A refusal of the host, with pf's code and detail when it gave them. */
export class FeedbackError extends Error {
  readonly code?: string;
  readonly detail?: string;
  constructor(message: string, code?: string, detail?: string) {
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

const route = '/api/feedback';
const str = (value: unknown): value is string => typeof value === 'string';
const invalid = () => new FeedbackError('主机返回了无效的反馈数据。');

async function request(path: string, body?: unknown): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetchWithLogin(`${route}/${path}`, {
      method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
  } catch {
    throw new FeedbackError('无法连接主机，请重试。');
  }
  const data = object(await response.json().catch(() => undefined));
  if (!response.ok) {
    throw new FeedbackError(str(data?.error) ? data.error : `主机请求失败（HTTP ${response.status}）。`,
      str(data?.code) ? data.code : undefined, str(data?.detail) ? data.detail : undefined);
  }
  if (!data) throw invalid();
  return data;
}

function readItem(value: unknown): FeedbackItem {
  const item = object(value);
  if (!item || !str(item.id) || !str(item.label) || !str(item.content)) throw invalid();
  return { id: item.id, label: item.label, content: item.content, ...(typeof item.bytes === 'number' && { bytes: item.bytes }) };
}

export async function readDraft(seed: FeedbackSeed, include: readonly ('chat' | 'code')[], clientVersion?: string): Promise<FeedbackDraft> {
  const chatText = include.includes('chat') && !seed.wi ? seed.chat?.() : undefined;
  const data = await request('preview', {
    ...(seed.wi && { wi: seed.wi, profile: seed.profile }), ...(seed.step && { step: seed.step }),
    ...(seed.workspace && { workspace: seed.workspace }), ...(seed.errorCode && { errorCode: seed.errorCode }),
    ...(seed.errorText && { errorText: seed.errorText }), ...(chatText && { chatText }),
    ...(clientVersion && { clientVersion }), include,
  });
  const draft = object(data.draft);
  if (!draft || !Array.isArray(draft.items)) throw invalid();
  const versions = object(draft.versions);
  return {
    kind: str(draft.kind) ? draft.kind : 'bug', summary: '', expected: '',
    ...(str(draft.error_code) && { error_code: draft.error_code }),
    versions: Object.fromEntries(Object.entries(versions ?? {}).filter((entry): entry is [string, string] => str(entry[1]))),
    items: draft.items.map(readItem),
  };
}

export async function sendFeedback(draft: FeedbackDraft, screenshot?: string): Promise<FeedbackSent> {
  const data = await request('send', { draft, ...(screenshot && { screenshot }) });
  const result = object(data.result);
  if (!result || !str(result.id) || !str(result.state) || !str(result.endpoint)) throw invalid();
  return result as FeedbackSent;
}

export async function readFeedbackList(): Promise<FeedbackList> {
  const data = await request('list');
  if (!Array.isArray(data.reports) || !Array.isArray(data.unreachable)) throw invalid();
  const reports = data.reports.map(value => {
    const row = object(value);
    if (!row || !str(row.id) || !str(row.created_at) || !str(row.summary) || !str(row.state)) throw invalid();
    return row as FeedbackRow;
  });
  return { reports, unreachable: data.unreachable.filter(str) };
}

/** A report's state as 「我的反馈」 says it. */
export function feedbackState(row: FeedbackRow): string {
  switch (row.state) {
    case 'queued': return '待发送';
    case 'rejected': return '未被接收';
    case 'sent': case 'received': return '已收到';
    case 'fixing': return '修复中';
    case 'fixed': return row.fixed_in ? `已在 ${row.fixed_in} 修复` : '已修复';
    case 'wontfix': return '不修复';
    default: return row.state;
  }
}
