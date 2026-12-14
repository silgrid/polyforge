import { AsyncLocalStorage } from 'node:async_hooks';
import { AihubClient, decodeAnswer } from '@polyforge/hub';
import { dirname } from 'node:path';
import { configFile, defaultConfigPath, defaultServer, indexOf, withEnv, workspacePlan, type ConfigDocument } from '@polyforge/settings';
import { asPfError } from '@polyforge/kernel';
import { exitCode } from '@polyforge/kernel';
import type { EngineRequest, EngineResponse, EngineTransport } from '@polyforge/contract/host';
import { callEngine, CallContext, ENGINE_TIMEOUT_MS, proxyBase, StationDownError, type StationLink } from '@polyforge/execution';
import { checkVersionTicket, milestoneAfterCutoff, version } from '@polyforge/host';
import { ParkError } from '@polyforge/execution';
import type { Identity } from '@polyforge/contract/host';
import { engineDownText } from '@polyforge/execution';
import { bindRegistry } from '@polyforge/hub/host';
import { pfConfigEnvironment, pfConcurrency, pfQueueLimit, pfBusy, pfTimedOut, PfRefusal, type Pf, type PfCallOptions } from '@polyforge/contract/host';
import { record, type Data } from './http.ts';

const maxDetail = 2000;

/** The only environment pf sees: its config, data dir and daemon socket — never a service secret, nor PF_USER_ID or
 * PF_PROFILE: a page's call names its connection, and its user is that hub section's user_id. */
const pfEnvironment = ['PATH', 'HOME', ...pfConfigEnvironment] as const;

export function pfEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(pfEnvironment.flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
}

/** The refusal of every call while no engine runs in this process (an embedding without one: tests, tools). */
const engineNotRunning = 'the station engine is not running';

/** A Pf whose every call refuses DAEMON-410 (engineNotRunning) and touches nothing. */
export function offlinePf(): Pf {
  const refuse = (op: string) => Promise.reject(new PfRefusal(op, { code: 'DAEMON-410', detail: engineNotRunning, declined: true }));
  return { hub: refuse, local: refuse, engineDown: () => engineNotRunning };
}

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
export type CallsOptions = {
  engine: () => PfEngine | null; down?: () => string | undefined; env: Readonly<Record<string, string | undefined>>; now?: () => Date;
  configPath?: string; retry?: () => void;
};

/** The context the station's own requests run in: outside any caller's env scope (the station reads its process env). */
const stationScope = AsyncLocalStorage.snapshot();

declare module '@polyforge/contract/host' {
  interface Pf { configPath?: string; retry?: () => void }
}

/** The station's pf: every call in this process, through `opts.engine`. */
export function assembleCalls(opts: CallsOptions): Pf {
  const { env } = opts;
  const path = opts.configPath || defaultConfigPath(env);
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

  // The base context's injected bits: this build's version and the host package's version gate (execution cannot
  // see the host package; the assembly wires them).
  const work = { versionCheck: checkVersionTicket, cutoff: milestoneAfterCutoff };
  function context(profile: string, cwd: string, deadline: AbortSignal, config?: ConfigDocument): CallContext {
    return new CallContext({
      config, configPath: opts.configPath ?? '', flagProfile: profile, env, cwd, now, version, work, link: link(deadline),
    });
  }

  return withRegistry({
    configPath: path, retry: opts.retry,
    hub: (op, at, body, options = {}) => slot(op, options, deadline => withEnv(env, async () => {
      const cli = context(at.profile, at.cwd, deadline, configFile(path).routing());
      return body({ ...await cli.opContext(), signal: deadline }, cli);
    })),
    local: (op, at, body, options = {}) => slot(op, options, deadline => withEnv(env, () => body(context(at.profile ?? '', at.cwd, deadline)))),
    engineDown,
  });
}

export function withRegistry(pf: Pf) {
  return bindRegistry(pf, {
    hubList: ctx => callEngine(ctx.engine, 'GET', '/profiles', { signal: ctx.signal }),
    // Keep the repair page available when an inaccessible workspace prevents engine startup.
    localRegistry(reason) {
      const file = pf.configPath || defaultConfigPath();
      const doc = configFile(file).routing();
      const profiles = [...new Set(['default', ...Object.keys(doc.hub)])].map(profile => {
        const plan = workspacePlan(doc, profile);
        return { profile, file, state: 'degraded', valid: true, server: doc.hub[profile]?.server ?? defaultServer,
          workspaces: plan.workspaces(), execution_disabled: reason, running: 0, pending: 0, pending_change: '',
          cell_max_concurrent_jobs: doc.hub[profile]?.max_jobs ?? 0 };
      });
      const index = profiles.flatMap(({ profile }) => indexOf(profile, workspacePlan(doc, profile)));
      return JSON.stringify({ dir: dirname(file), profiles, index });
    },
  });
}
