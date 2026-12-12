import { AsyncLocalStorage } from 'node:async_hooks';
import { homedir } from 'node:os';
import { AihubClient, decodeAnswer } from '@polyforge/hub';
import { defaultDaemonSocket, defaultServer, loadConfig, withEnv, zeroDaemonSettings } from '../../../packages/settings/src/index.ts';
import { Plan } from '../../../packages/workspace/src/index.ts';
import type { Config } from '../../../packages/settings/src/index.ts';
import { go, marshal } from '../../../packages/contract/index.ts';
import type { GoType } from '../../../packages/contract/index.ts';
import { asPfError } from '@polyforge/kernel';
import { CliContext, exitCode } from '../../pf/src/kernel/index.ts';
import type { EngineRequest, EngineResponse, EngineTransport, OpContext, StationLink } from '../../pf/src/kernel/index.ts';
import { ENGINE_TIMEOUT_MS, proxyBase, StationDownError } from '../../pf/src/transport/index.ts';
import { ParkError } from '../../pf/src/verbs/exec/index.ts';
import type { Identity } from './routes/index.ts';
import { engineDownText } from '../../../packages/execution/src/engine-state.ts';
import { redactedTail } from '../../../packages/session/src/harnesses.ts';
import { HttpError, record } from './http.ts';
import type { Data } from './http.ts';

// The station's pf (polyforge#286 dev.30 SVCPF): the service calls the pf library's functions in its own process — an
// op with the routed Cell's OpContext (its AIHub through the station's /aihub proxy, its engine face: the Router's
// dispatch), or a local entry (config, init, lanes) with a CliContext whose station requests take the same in-process
// link. A call answers the function's value, or rejects with a PfRefusal: pf's typed refusal (code, detail, extra),
// a local check (no code), or no answer within its time limit. Reach: the user face only — the calls carry no token
// (Identity kind 'user'); a step or task agent reaches the station only over its socket with its token.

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
  hub<R>(op: string, at: PfHub, body: (ctx: OpContext, cli: CliContext) => Promise<R>, options?: PfCallOptions): Promise<R>;
  local<R>(op: string, at: { profile?: string; cwd: string }, body: (cli: CliContext) => Promise<R>, options?: PfCallOptions): Promise<R>;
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

const maxDetail = 2000;

function clean(text: string, secret?: string): string {
  let value = text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ').trim();
  if (secret) value = value.replaceAll(secret, '[redacted]');
  return value.length > maxDetail ? `${value.slice(0, maxDetail)}…` : value;
}

/** Any error of a pf function as its PfRefusal. */
function refusalOf(op: string, error: unknown, secret?: string): PfRefusal {
  if (error instanceof PfRefusal) return error;
  // `pf answer` to a parked work item says which door it was before the refusal
  const context = error instanceof ParkError ? clean(error.message, secret) : undefined;
  const cause = error instanceof ParkError ? error.cause : error;
  const typed = asPfError(cause);
  let extra: Data | undefined;
  try { extra = typed?.extra ? record(JSON.parse(typed.extra.text)) : undefined; } catch { extra = undefined; }
  const detail = typed ? clean(typed.detail || typed.code, secret) : clean(cause instanceof Error ? cause.message : String(cause), secret);
  return new PfRefusal(op, { code: typed?.code, detail, extra, context, declined: exitCode(cause) === 1 }, { cause: error });
}

/**
 * At most this many pf calls run at once across the whole service: every call goes through one Pf, and the callers'
 * own limits (a list merges its pairs four at a time) still apply inside it. A call over the limit waits for a slot in
 * arrival order, and its time limit counts only once it started. A waiting call whose signal aborts (its request ended)
 * leaves the queue.
 */
export const pfConcurrency = 8;
/**
 * At most this many calls wait for a slot: one more is refused `busy` at once (pfBusy, 429) and never runs. A page's
 * reads queue a few dozen at most, so only a pf that stopped answering fills it; the cap keeps the waiting bounded.
 */
export const pfQueueLimit = 128;
/** The detail of a call refused because the queue was full. */
export const pfBusy = `主机正忙：已有 ${pfQueueLimit} 个 pf 调用在排队，请稍后重试。`;

/** The service-wide slots, the abort of a waiting call, the time limit: `task` runs once it holds a slot. */
function slots() {
  let running = 0;
  const waiting: (() => void)[] = [];

  function acquire(op: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (running < pfConcurrency) {
      running++;
      return Promise.resolve();
    }
    if (waiting.length >= pfQueueLimit) return Promise.reject(new PfRefusal(op, { detail: pfBusy, declined: true, busy: true }));
    return new Promise((resolve, reject) => {
      const turn = () => {
        signal?.removeEventListener('abort', leave);
        resolve();
      };
      const leave = () => {
        waiting.splice(waiting.indexOf(turn), 1);
        reject(signal!.reason);
      };
      waiting.push(turn);
      signal?.addEventListener('abort', leave, { once: true });
    });
  }

  /** Hands the slot to the next waiting call, or frees it. */
  function release(): void {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }

  return async <R>(op: string, { timeoutMs = 10_000, signal, secret }: PfCallOptions, task: (deadline: AbortSignal) => Promise<R>): Promise<R> => {
    await acquire(op, signal);
    const deadline = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // answered first: whatever the call makes of its abort comes after
        reject(new PfRefusal(op, { detail: pfTimedOut, declined: false, timedOut: true }));
        deadline.abort(new Error(pfTimedOut));
      }, timeoutMs);
    });
    try {
      return await Promise.race([task(deadline.signal).catch(error => { throw refusalOf(op, error, secret?.trim() || undefined); }), late]);
    } finally {
      clearTimeout(timer);
      release();
    }
  };
}

/** What the station's pf needs of the engine: its Router's dispatch. */
export interface PfEngine {
  dispatch(req: EngineRequest, identity: Identity): Promise<EngineResponse>;
}

/**
 * `engine`: the running engine's Router, or null while it is not running (each call that needs it then refuses
 * DAEMON-410 with the page's sentence, `down` its reason). `env`: the environment pf sees (pfEnv); every config path
 * the library derives reads it (settings withEnv), never the process's.
 */
export type StationPfOptions = {
  engine: () => PfEngine | null; down?: () => string | undefined; env: Readonly<Record<string, string | undefined>>; now?: () => Date;
};

/** The context the station's own requests run in: outside any caller's env scope (the station reads its process env). */
const stationScope = AsyncLocalStorage.snapshot();

/** The config a local entry runs with (Go Run's zero Config for a NoConfigLoad verb): the defaults, the socket from the env. */
function localConfig(): Config {
  return {
    server: defaultServer, apiKey: '', daemonSocket: defaultDaemonSocket(), userID: '', mapping: Plan.empty(), claudeBin: '',
    daemon: zeroDaemonSettings(), memoryPolicy: null, retiredModelLine: 0, stepTiers: null,
  };
}

const noInput = { readAll: () => Buffer.alloc(0) };
const discard = { write() {} };

/** The station's pf: every call in this process, through `opts.engine`. */
export function createStationPf(opts: StationPfOptions): Pf {
  const { env } = opts;
  const now = opts.now ?? (() => new Date());
  const slot = slots();
  const engineDown = () => opts.engine() ? undefined : engineDownText(opts.down?.());
  const notRunning = () => engineDownText(opts.down?.());

  /** The in-process link of one call: each request through the Router, ended by the call's deadline. */
  function link(deadline: AbortSignal): StationLink {
    const face = (profile: string): EngineTransport => ({
      request(req) {
        const engine = opts.engine();
        if (!engine) return Promise.reject(new StationDownError(notRunning()));
        const signal = req.signal ? AbortSignal.any([req.signal, deadline]) : deadline;
        return stationScope(() => engine.dispatch({ ...req, signal }, { kind: 'user', profile }));
      },
    });
    const hub = (profile: string, refusal?: Error | null) => new AihubClient(proxyBase, '', {
      timeoutMs: ENGINE_TIMEOUT_MS,
      transport: {
        async send(x) {
          if (refusal) throw refusal;
          const engine = opts.engine();
          if (!engine) throw new StationDownError(notRunning());
          const headers: Record<string, string> = {};
          for (let i = 0; i + 1 < x.headers.length; i += 2) headers[x.headers[i]!.toLowerCase()] = x.headers[i + 1]!;
          const signal = AbortSignal.any([x.signal, deadline]);
          const res = await stationScope(() => engine.dispatch({ method: x.method, path: x.requestURI, headers, body: x.body, signal }, { kind: 'user', profile }));
          const answerHeaders = Object.fromEntries(Object.entries(res.headers).map(([name, value]) => [name, [value]]));
          return decodeAnswer(res.status, answerHeaders, Buffer.from(res.body.buffer, res.body.byteOffset, res.body.byteLength), x.gzip);
        },
      },
    });
    return {
      engine: (profile, route) => route.refusal ? { request: () => Promise.reject(route.refusal) } : face(profile),
      hub: (profile, route) => hub(profile, route.refusal),
    };
  }

  function context(cfg: Config, profile: string, cwd: string, deadline: AbortSignal): CliContext {
    return new CliContext({
      cfg, json: true, stdout: discard, stderr: discard, stdin: noInput, configPath: '', flagServer: '', flagAPIKey: '', flagSocket: '',
      flagUser: '', flagProfile: profile, env, cwd, now, link: link(deadline),
    });
  }

  return {
    hub: (op, at, body, options = {}) => slot(op, options, deadline => withEnv(env, async () => {
      const cli = context(loadConfig(''), at.profile, at.cwd, deadline);
      return body({ ...await cli.opContext(), signal: deadline }, cli);
    })),
    local: (op, at, body, options = {}) => slot(op, options, deadline => withEnv(env, () => body(context(localConfig(), at.profile ?? '', at.cwd, deadline)))),
    engineDown,
  };
}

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
 * A refusal as a route's error: `message` (the route's sentence) at pfStatus (`status` where a route reads a code
 * otherwise: an old AIHub's CORE-404 is "unsupported", 501), with pf's code beside it; for a write also its outcome —
 * `refused` when pf declined (nothing was written), else `unknown`.
 */
export function pfHttpError(refusal: PfRefusal, message: string, options: { write?: boolean; extra?: Data; status?: number } = {}): HttpError {
  return new HttpError(options.status ?? pfStatus(refusal), message, {
    ...(refusal.code ? { code: refusal.code } : {}), ...options.extra,
    ...(options.write ? { ok: false, outcome: refusal.declined ? 'refused' : 'unknown' } : {}),
  });
}

// ---- read failures, as a page shows them (「复制详情」) ------------------------------------------------------------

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
  const flat = redactedTail(text.replace(/\s+/g, ' ').trim(), [[homedir(), '~']]);
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** The cause in a few words: pf's code and message, its time limit, the answer's missing part. */
function failureCause({ refusal, timeout, shape, op }: ReadFailure): string {
  if (!refusal) return `pf 的输出缺少${shape}`;
  if (refusal.timedOut) return `pf 未在 ${timeout / 1000} 秒内返回`;
  const said = oneLine(refusal.detail).replace(/。$/, '');
  // The paged summary list (polyforge#286) needs an AIHub that knows it; it never falls back to the whole list.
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
  const lines = [where, `步骤：${step}`, `调用：进程内调用 ${op}（${profile ? `AIHub ${profile}，` : ''}目录 ${redactedTail(cwd, home)}）`,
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
