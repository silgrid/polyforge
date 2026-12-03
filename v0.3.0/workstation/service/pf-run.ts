import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { ServerResponse } from 'node:http';

// The workstation service's one way to run pf: argv without a shell, a fixed environment allowlist, a timeout,
// secrets on stdin only, JSON on stdout and the `--json` error envelope on stderr. Callers put `--json` (and
// `--profile <cell>` wherever a Cell is meant) in `args` themselves.
const maxOutputBytes = 8 * 1024 * 1024;
const maxDetail = 2000;
/** A `refused` result's detail when pf did not finish within its time limit and was killed (`timedOut`). */
const pfTimedOut = 'pf 未在时限内返回。';
/** How the station words a pf it cannot start (`missing`). */
export const pfMissing = '主机未找到 pf。';
/** Where pf finds its CLI config (the host's Cells), its data dir and its daemon socket; the browser terminal gets them too. */
export const pfConfigEnvironment = ['XDG_CONFIG_HOME', 'POLYFORGE_DATA_DIR', 'PF_DAEMON_SOCKET'] as const;
/** The only environment a pf child inherits: its config, data dir and daemon socket — never a service secret. */
const pfEnvironment = ['PATH', 'HOME', ...pfConfigEnvironment] as const;

export function pfEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(pfEnvironment.flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]]));
}

/**
 * One pf invocation's outcome.
 * - `json`: exit 0 with a JSON document on stdout (pf may still print notes on stderr).
 * - `refused`: pf ran and did not succeed. `code`/`detail` come from the one-line `--json` stderr envelope
 *   (`{"code":"DAEMON-409","detail":"…","extra":{…}}`), else from its last stderr line (local usage errors carry no
 *   code). With an envelope, `extra` is its `extra` object as is (e.g. `pf answer`'s DAEMON-409 with a `WAKE_*`
 *   reason: the answer was recorded, only the wake-up failed) and `context` the stderr lines pf printed before it,
 *   joined with "\n" as printed (some verbs add a context line ahead of the envelope).
 *   `exit` is pf's exit status (1 client-class, 2 server-class or usage); `null` when pf never reported one — timed
 *   out, killed or flooded its output — so a write's outcome is unknown; `timedOut` marks the time limit. `value` is
 *   stdout's JSON when a failing pf still printed one (e.g. `workflows validate` reports `ok:false` with exit 1).
 * - `missing`: the pf executable cannot be started.
 */
export type PfResult =
  | { kind: 'json'; value: unknown }
  | { kind: 'refused'; code?: string; detail: string; exit: number | null; value?: unknown;
      context?: string; extra?: Record<string, unknown>; timedOut?: true }
  | { kind: 'missing' };

export type PfRefusal = Extract<PfResult, { kind: 'refused' }>;

/** A refusal pf itself reported: it ran, exited 1 and declined (a typed code, or a local usage error); nothing was written. */
export function declined(result: PfResult): result is PfRefusal & { exit: 1 } {
  return result.kind === 'refused' && result.exit === 1;
}

/** pf's words for a refusal on one line: `<code>: <detail>`, or the detail alone without a code; '' when pf said nothing. */
export function pfReason(result: PfRefusal): string {
  const detail = result.detail.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
  return result.code && detail ? `${result.code}: ${detail}` : detail;
}

/**
 * `secret`: text redacted from any detail echoed back; set it (to the stdin content) only when stdin carries one.
 * `signal`: while the call waits for a slot, its abort takes it out of the queue (runPf rejects with the signal's
 * reason and pf never runs); once pf started, it runs to its end as usual. Pass it only for a call its request alone
 * waits for (requestAborted), never for a read other requests share.
 */
type PfRunOptions = { cwd: string; stdin?: string; secret?: string; timeoutMs?: number; signal?: AbortSignal };

function clean(text: string, secret?: string): string {
  let value = text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ').trim();
  if (secret) value = value.replaceAll(secret, '[redacted]');
  return value.length > maxDetail ? `${value.slice(0, maxDetail)}…` : value;
}

type Reason = { code?: string; detail: string; context?: string; extra?: Record<string, unknown> };

function envelope(stderr: string, secret?: string): Reason | undefined {
  const lines = stderr.split('\n');
  for (let index = lines.length - 1; index >= 0; index--) {
    let doc: unknown;
    try { doc = JSON.parse(lines[index].trim()); } catch { continue; }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) continue;
    const { code, detail, extra } = doc as Record<string, unknown>;
    if (typeof code !== 'string' || !/^[A-Z]+-\d{3}$/.test(code)) continue;
    const before = lines.slice(0, index).join('\n');
    return {
      code, detail: clean(typeof detail === 'string' && detail ? detail : code, secret),
      ...(before.trim() ? { context: secret ? before.replaceAll(secret, '[redacted]') : before } : {}),
      ...(extra && typeof extra === 'object' && !Array.isArray(extra) ? { extra: extra as Record<string, unknown> } : {}),
    };
  }
  const last = lines.map(line => line.trim()).filter(Boolean).at(-1);
  if (last) return { detail: clean(last.replace(/^pf: /, ''), secret) };
}

/**
 * At most this many pf processes run at once across the whole service: every pf call goes through runPf, and the
 * callers' own limits (a list merges its pairs four at a time) still apply inside it. A call over the limit waits
 * for a slot in arrival order — it is queued, never refused — and its timeout counts only once pf has started. A
 * waiting call whose signal aborts (its request ended) leaves the queue.
 */
export const pfConcurrency = 8;
let running = 0;
const waiting: (() => void)[] = [];

function acquire(signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (running < pfConcurrency) {
    running++;
    return Promise.resolve();
  }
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

/** Aborts when the response's connection closes before the answer was sent (the client gave up or timed out). */
export function requestAborted(res: ServerResponse): AbortSignal {
  const gone = new AbortController();
  if (res.destroyed && !res.writableFinished) gone.abort();
  else res.once('close', () => { if (!res.writableFinished) gone.abort(); });
  return gone.signal;
}

function parse(stdout: Buffer): { value: unknown } | undefined {
  try { return { value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(stdout)) }; }
  catch { return; }
}

/**
 * Runs `bin args…` in `cwd` (default timeout 10 s, 8 MiB per stream), within the service-wide limit pfConcurrency.
 * `stdin` is the only channel for a secret: argv and the environment never carry one. A caller passing a secret names
 * it as `secret`, and only that text is redacted from any detail echoed back — ordinary stdin (a work item body, an
 * answer) is never redacted.
 */
export async function runPf(bin: string, args: readonly string[], options: PfRunOptions): Promise<PfResult> {
  await acquire(options.signal);
  try { return await execPf(bin, args, options); }
  finally { release(); }
}

function execPf(bin: string, args: readonly string[], { cwd, stdin, secret: given, timeoutMs = 10_000 }: PfRunOptions): Promise<PfResult> {
  const secret = given?.trim() || undefined;
  return new Promise(resolve => {
    const child = execFile(bin, args, {
      cwd, env: pfEnv(), timeout: timeoutMs, maxBuffer: maxOutputBytes, killSignal: 'SIGKILL', encoding: 'buffer', shell: false,
    }, (error, stdout, stderr) => {
      if (!error) {
        const parsed = parse(stdout);
        return resolve(parsed ? { kind: 'json', value: parsed.value } : { kind: 'refused', detail: 'pf 返回了无法解析的输出。', exit: 0 });
      }
      const code = (error as NodeJS.ErrnoException).code as unknown;
      if (code === 'ENOENT' || code === 'EACCES') {
        return resolve(existsSync(cwd) ? { kind: 'missing' } : { kind: 'refused', detail: 'pf 的工作目录不存在。', exit: null });
      }
      if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return resolve({ kind: 'refused', detail: 'pf 的输出过大。', exit: null });
      if (error.killed) return resolve({ kind: 'refused', detail: pfTimedOut, exit: null, timedOut: true });
      // Killed from outside (the OOM killer, an operator): the signal is the cause.
      if (error.signal) return resolve({ kind: 'refused', detail: `pf 被信号 ${error.signal} 结束。`, exit: null });
      if (typeof code !== 'number') return resolve({ kind: 'refused', detail: 'pf 的输出无法读取。', exit: null });
      const reason = envelope(stderr.toString('utf8'), secret) ?? { detail: `pf 以状态 ${code} 退出。` };
      const parsed = parse(stdout);
      resolve({ kind: 'refused', ...reason, exit: code, ...(parsed ? { value: parsed.value } : {}) });
    });
    // pf may exit before reading stdin; a broken pipe is not a result.
    child.stdin?.on('error', () => {});
    child.stdin?.end(stdin ?? '');
  });
}
