import { homedir } from 'node:os';
import { failure, PfError, redactedDetail } from '@polyforge/kernel';
import { threadComment, type ThreadComment } from '../wire/client/jobs-wire.ts';
import type { ThreadComment as StoredThreadComment } from './gen/api.ts';
import { marshal } from './gojson.ts';
import type { GoType } from './gotype.ts';

type Data = Record<string, unknown>;
function record(value: unknown): Data | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Data : undefined;
}

export interface CallContexts extends Record<string, unknown> {}

export const pfTimedOut = 'pf 未在时限内返回。';
export const pfConfigEnvironment = ['XDG_CONFIG_HOME', 'POLYFORGE_DATA_DIR', 'POLYFORGE_CONFIG_DIR', 'PF_DAEMON_SOCKET'] as const;

export type PfCallOptions = { timeoutMs?: number; signal?: AbortSignal; secret?: string };

export type PfHub = { profile: string; cwd: string };

export interface Pf {
  hub<R>(op: string, at: PfHub, body: (ctx: CallContexts['hub'], cli: CallContexts['local']) => Promise<R>, options?: PfCallOptions): Promise<R>;
  local<R>(op: string, at: { profile?: string; cwd: string }, body: (cli: CallContexts['local']) => Promise<R>, options?: PfCallOptions): Promise<R>;
  engineDown(): string | undefined;
}

export class PfRefusal extends Error {
  readonly op: string;
  readonly code: string;
  readonly detail: string;
  readonly extra: Data | undefined;
  readonly context: string | undefined;
  readonly declined: boolean;
  readonly timedOut: boolean;
  readonly busy: boolean;
  constructor(op: string, r: { code?: string; detail: string; extra?: Data; context?: string; declined: boolean; timedOut?: boolean; busy?: boolean },
    options?: ErrorOptions) {
    super(r.code ? `${r.code}: ${r.detail}` : r.detail, options);
    this.name = 'PfRefusal';
    this.op = op;
    this.code = r.code ?? '';
    this.detail = r.detail;
    this.extra = r.extra;
    this.context = r.context;
    this.declined = r.declined;
    this.timedOut = r.timedOut === true;
    this.busy = r.busy === true;
  }

  reason(): string {
    const detail = this.detail.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
    return this.code && detail ? `${this.code}: ${detail}` : detail;
  }
}

export const pfConcurrency = 8;
export const pfQueueLimit = 128;
export const pfBusy = `主机正忙：已有 ${pfQueueLimit} 个 pf 调用在排队，请稍后重试。`;

export function settled<R>(call: Promise<R>): Promise<R | PfRefusal> {
  return call.catch(error => {
    if (error instanceof PfRefusal) return error;
    throw error;
  });
}

export function jsonOf(raw: Uint8Array | null | undefined): unknown {
  if (!raw || raw.length === 0) return undefined;
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)); } catch { return undefined; }
}

export function wire<T>(type: GoType<T>, value: T): unknown {
  return JSON.parse(marshal(type, value));
}

export function pfStatus(refusal: PfRefusal): number {
  if (refusal.timedOut) return 504;
  if (refusal.busy) return 429;
  if (!refusal.declined) return 502;
  if (!refusal.code) return 409;
  if (refusal.code === 'DAEMON-410') return 503;
  if (refusal.code === 'HTTP-404' || refusal.code === 'HTTP-405') return 501;
  const status = Number(/^[A-Z]+-(4\d\d)$/.exec(refusal.code)?.[1]);
  return status && status !== 401 ? status : 502;
}


export function verifyWritten(verify: () => void): void {
  try { verify(); } catch (error) {
    if (!(error instanceof PfError)) throw error;
    throw failure(error.httpStatus, error.detail, { ...JSON.parse(error.extra?.text ?? '{}'), ok: false, outcome: 'unknown' });
  }
}

export type CommentInput = { body: string; reply_to?: string };

export function commentInput(body: unknown, replyTo: unknown): CommentInput | undefined {
  if (typeof body !== 'string' || !body.trim() || (replyTo !== undefined && (typeof replyTo !== 'string' || !replyTo))) return;
  return { body, ...(replyTo !== undefined && { reply_to: replyTo }) };
}

export function commentAnswer(result: StoredThreadComment | PfRefusal, on: '这张工单' | '这条记忆'): { ok: true; comment: ThreadComment } {
  if (!(result instanceof PfRefusal)) return { ok: true, comment: threadComment(result) };
  const extra = { ...(result.code && { code: result.code }), ok: false };
  if (!result.busy && !/-4\d\d$/.test(result.code)) {
    throw failure(pfStatus(result), '没有收到回音，可能已经发出去了，先看看上面有没有。', { ...extra, outcome: 'unknown' });
  }
  throw failure(pfStatus(result), commentRefusal(result, on), { ...extra, outcome: 'refused' });
}

function commentRefusal({ code, extra, detail }: PfRefusal, on: string): string {
  if (extra?.reason === 'PROJECT_DEACTIVATED') return '这个项目已停用，不能评论。';
  if (code.endsWith('-403')) return '你在这个项目里只能看，不能评论。';
  if (code === 'CORE-422') return '评论里像有密码或密钥，没有发出去。删掉后再发。';
  if (code === 'HTTP-404') return 'AIHub 还没升级到能写评论的版本，没有发出去。';
  if (code.endsWith('-404')) return `${on}或要回复的评论找不到了，没有发出去。`;
  return `没有发出去：${detail}`;
}

export type ReadFailure = Readonly<{
  where: string; step: string; op: string; profile: string; cwd: string; timeout: number; refusal?: PfRefusal; shape?: string; value?: unknown;
}>;

export function readFailure(where: string, step: string, op: string, at: { profile?: string; cwd: string }, timeout: number, outcome: unknown,
  shape: string): ReadFailure {
  const base = { where, step, op, profile: at.profile ?? '', cwd: at.cwd, timeout, shape };
  return outcome instanceof PfRefusal ? { ...base, refusal: outcome } : { ...base, value: outcome };
}

function oneLine(text: string, max = 300): string {
  const flat = redactedDetail(text.replace(/\s+/g, ' ').trim(), [[homedir(), '~']]);
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function failureCause({ refusal, timeout, shape }: ReadFailure): string {
  if (!refusal) return `pf 的输出缺少${shape}`;
  if (refusal.timedOut) return `pf 未在 ${timeout / 1000} 秒内返回`;
  const said = oneLine(refusal.detail).replace(/。$/, '');
  return refusal.code ? `pf 返回 ${refusal.code}：${said}` : said;
}

function failureDetail(failure: ReadFailure): string {
  const { where, step, op, profile, cwd, timeout, refusal } = failure;
  const home: [string, string][] = [[homedir(), '~']];
  const lines = [where, `步骤：${step}`, `调用：进程内调用 ${op}（${profile ? `AIHub ${profile}，` : ''}目录 ${redactedDetail(cwd, home)}）`,
    `时限：${timeout / 1000} 秒`, `原因：${failureCause(failure)}`];
  if (refusal) {
    if (refusal.code) lines.push(`错误码：${refusal.code}`);
    lines.push(`信息：${oneLine(refusal.detail, 2000)}`);
    if (refusal.context) lines.push(`上下文：${oneLine(refusal.context, 2000)}`);
  } else {
    const value = record(failure.value);
    lines.push(`内容：${value ? `顶层字段 ${oneLine(Object.keys(value).slice(0, 20).join(', ')) || '（无）'}` : '不是 JSON 对象'}`);
  }
  return lines.join('\n');
}

export function failureReport(failures: readonly ReadFailure[], what: string, log = 'work-items'): { reason?: string; detail?: string } {
  if (!failures.length) return {};
  const causes = [...new Set(failures.map(failure => `${failure.where}：${failureCause(failure)}`))];
  const shown = causes.slice(0, 3);
  const more = causes.length - shown.length;
  const reason = `${shown.join('；')}${more ? `；另有 ${more} 处` : ''}。`;
  const detail = failures.map(failureDetail).join('\n\n');
  console.error(`[${log}] ${what}${reason}\n${detail}`);
  return { reason, detail };
}
