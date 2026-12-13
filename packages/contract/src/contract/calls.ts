import { homedir } from 'node:os';
import { redactedDetail } from '@polyforge/kernel';
import { marshal } from './gojson.ts';
import { go, type GoType } from './gotype.ts';

type Data = Record<string, unknown>;
function record(value: unknown): Data | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Data : undefined;
}

/** The application supplies the concrete contexts for its in-process calls. */
export interface CallContexts extends Record<string, unknown> {}

/** A refusal's detail when pf did not answer within its time limit (`timedOut`). */
export const pfTimedOut = 'pf 未在时限内返回。';
/** Where pf finds its CLI config (the host's Cells), its data dir and its daemon socket; the browser terminal gets them too. */
export const pfConfigEnvironment = ['XDG_CONFIG_HOME', 'POLYFORGE_DATA_DIR', 'PF_DAEMON_SOCKET'] as const;
/**
 * The only environment pf sees: its config, data dir and daemon socket — never a service secret, nor PF_USER_ID or
 * PF_PROFILE: a page's call names its Cell, and its user is that Cell file's user_id.
 */
const pfEnvironment = ['PATH', 'HOME', ...pfConfigEnvironment] as const;

export function pfEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(pfEnvironment.flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
}

/**
 * `timeoutMs` (default 10 s): past it the call rejects `timedOut` and its requests are aborted. `signal`: while the
 * call waits for a slot, its abort takes it out of the queue (the call rejects with the signal's reason and nothing
 * runs); once it started, it runs to its end. Pass it only for a call its request alone waits for (requestAborted),
 * never for a read other requests share. `secret`: a value the call carries (an api key) that no refusal may repeat.
 */
export type PfCallOptions = { timeoutMs?: number; signal?: AbortSignal; secret?: string };

/** A Cell-scoped call: the Cell (its profile) and the directory it runs in. */
export type PfHub = { profile: string; cwd: string };

/**
 * The station's pf. `op` names the call (`queue`, `config set`, …): the refusals and the failure details say it.
 * - `hub`: one Cell's business — its AIHub and its engine face — after the Host file loads (a broken one refuses).
 * - `local`: a local library entry (config, init, lanes, the Cell registry and lifecycle through cli.hostContext());
 *   no config load; `profile` routes it as --profile does.
 * - `engineDown`: while no engine runs, the sentence the pages show (engine-state.ts); undefined while it runs.
 */
export interface Pf {
  hub<R>(op: string, at: PfHub, body: (ctx: CallContexts['hub'], cli: CallContexts['local']) => Promise<R>, options?: PfCallOptions): Promise<R>;
  local<R>(op: string, at: { profile?: string; cwd: string }, body: (cli: CallContexts['local']) => Promise<R>, options?: PfCallOptions): Promise<R>;
  engineDown(): string | undefined;
}

/**
 * Why a pf call did not answer. `code`: pf's typed refusal code ('' for a local check). `declined`: pf refused — a
 * client-class failure (exitCode 1): nothing was written. `timedOut`: no answer within the time limit — a write's
 * outcome is unknown. Neither: a server-class failure (exitCode 2), a write's outcome unknown too. `busy`: the service's
 * queue of waiting calls was full, so the call never ran (declined, no code). `context`: the line pf says ahead of the
 * refusal (an answer to a parked work item); `extra`: the refusal envelope's extra object.
 */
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

  /** pf's words on one line: `<code>: <detail>`, or the detail alone without a code. */
  reason(): string {
    const detail = this.detail.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
    return this.code && detail ? `${this.code}: ${detail}` : detail;
  }
}

export const pfConcurrency = 8;
/**
 * At most this many calls wait for a slot: one more is refused `busy` at once (pfBusy, 429) and never runs. A page's
 * reads queue a few dozen at most, so only a pf that stopped answering fills it; the cap keeps the waiting bounded.
 */
export const pfQueueLimit = 128;
/** The detail of a call refused because the queue was full. */
export const pfBusy = `主机正忙：已有 ${pfQueueLimit} 个 pf 调用在排队，请稍后重试。`;
/** The refusal of every call while no engine runs in this process (an embedding without one: tests, tools). */
export const engineNotRunning = 'the station engine is not running';

/** A Pf whose every call refuses DAEMON-410 (engineNotRunning) and touches nothing. */
export function offlinePf(): Pf {
  const refuse = (op: string) => Promise.reject(new PfRefusal(op, { code: 'DAEMON-410', detail: engineNotRunning, declined: true }));
  return { hub: refuse, local: refuse, engineDown: () => engineNotRunning };
}

/** A call's value or its refusal, for a read that reports its failure beside others; any other rejection (an abort) passes. */
export function settled<R>(call: Promise<R>): Promise<R | PfRefusal> {
  return call.catch(error => {
    if (error instanceof PfRefusal) return error;
    throw error;
  });
}

/** A server body pf answered as is (RawJSON) as its JSON value; undefined when it is none (empty, not JSON). */
export function jsonOf(raw: Uint8Array | null | undefined): unknown {
  if (!raw || raw.length === 0) return undefined;
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)); } catch { return undefined; }
}

/**
 * A typed value of pf (a decoded answer, a --json document) in the JSON shape the pages read: encoded with its
 * descriptor, read back once in memory. go.any encodes a document of GoTyped parts.
 */
export function wire<T>(type: GoType<T>, value: T): unknown {
  return JSON.parse(marshal(type, value));
}

/** A --json document whose parts carry their own encoding (GoTyped), in the pages' JSON shape. */
export function wireDoc(value: unknown): unknown {
  return wire(go.any, value);
}

// ---- refusals as the routes answer them (U4) ------------------------------------------------------------------

/**
 * A refusal's HTTP status, one table for every route: no answer in time 504; the queue full (busy) 429; a server-class
 * failure 502; pf's refusal by its code — AUTH-401 and any other *-401 502 (the Cell's key, never the page's login),
 * DAEMON-410 503 (no engine), HTTP-404/405 501 (an AIHub that predates the route), any other <family>-4nn nn, a local
 * check (no code) 409.
 */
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


/**
 * A read pf did not answer usably: whose it was (an AIHub·项目 for a queue, an AIHub for its tasks or jobs, a part of
 * the settings), the step, the call (`op` in `cwd`, `profile` its AIHub — '' a Host-wide call), its time limit, and
 * either pf's refusal or, for an answer that lacked what the read needs, `shape` naming it and the `value` it got.
 */
export type ReadFailure = Readonly<{
  where: string; step: string; op: string; profile: string; cwd: string; timeout: number; refusal?: PfRefusal; shape?: string; value?: unknown;
}>;

/** A failure of one read: `outcome` is the call's refusal, or the answer that lacked `shape`. */
export function readFailure(where: string, step: string, op: string, at: { profile?: string; cwd: string }, timeout: number, outcome: unknown,
  shape: string): ReadFailure {
  const base = { where, step, op, profile: at.profile ?? '', cwd: at.cwd, timeout, shape };
  return outcome instanceof PfRefusal ? { ...base, refusal: outcome } : { ...base, value: outcome };
}

/** pf's words on one capped line, HOME shortened and anything credential-like masked. */
function oneLine(text: string, max = 300): string {
  const flat = redactedDetail(text.replace(/\s+/g, ' ').trim(), [[homedir(), '~']]);
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** The cause in a few words: pf's code and message, its time limit, the answer's missing part. */
function failureCause({ refusal, timeout, shape, op }: ReadFailure): string {
  if (!refusal) return `pf 的输出缺少${shape}`;
  if (refusal.timedOut) return `pf 未在 ${timeout / 1000} 秒内返回`;
  const said = oneLine(refusal.detail).replace(/。$/, '');
  // The paged summary list needs an AIHub that knows it; it never falls back to the whole list.
  if (op === 'queue') {
    if (refusal.code === 'CORE-404' && refusal.detail.startsWith('queue --summary:')) {
      return `AIHub 版本过旧，不支持工单摘要列表，请升级 AIHub（pf 返回 ${refusal.code}：${said}）`;
    }
    if (!refusal.code && refusal.detail.startsWith('queue --after:')) return `AIHub 版本过旧，不支持工单列表分页，请升级 AIHub（pf：${said}）`;
    // 只看我的 (polyforge#286 dev.31): an AIHub that ignores mine= answers every work item, which pf refuses
    if (!refusal.code && refusal.detail.startsWith('queue --mine:')) return `AIHub 版本过旧，不支持按我筛选，请升级 AIHub（pf：${said}）`;
  }
  return refusal.code ? `pf 返回 ${refusal.code}：${said}` : said;
}

/** One failure for 「复制详情」: the step, the in-process call (op, its AIHub, its directory), pf's code, message and context. */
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

/**
 * Failures as `reason` (one line: whose read and why) and `detail` (what 「复制详情」 copies), also written to the host
 * log under `[<log>]`. Without a failure: no fields.
 */
export function failureReport(failures: readonly ReadFailure[], what: string, log = 'work-items'): { reason?: string; detail?: string } {
  if (!failures.length) return {};
  // The reads of one pair (one per status) often fail alike: each different cause once.
  const causes = [...new Set(failures.map(failure => `${failure.where}：${failureCause(failure)}`))];
  const shown = causes.slice(0, 3);
  const more = causes.length - shown.length;
  const reason = `${shown.join('；')}${more ? `；另有 ${more} 处` : ''}。`;
  const detail = failures.map(failureDetail).join('\n\n');
  console.error(`[${log}] ${what}${reason}\n${detail}`);
  return { reason, detail };
}
