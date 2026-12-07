import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { stripVTControlCharacters } from 'node:util';
import { record } from './http.ts';
import { errorText } from '@polyforge/pf-core/errors';

// What the host's on-demand tool installs share (gh in github.ts, Tailscale in tailscale-install.ts and host-remote.ts,
// Pi and Claude Code in harnesses.ts, the Bundle bootstrap's runner in host-update.ts): a failure with its page sentence
// and 「复制详情」 detail, the network reason of a failed request, a bounded https GET and a download with a stall timer,
// short and long child processes (a long one in its own process group, its pid recorded so the next station can kill
// a leftover; its group stop is mise's in host-env.ts too), and the redacted tail of a tool's output.

/** A step's failure: `message` is the page's one line, `detail` what 「复制详情」 copies, `reason` a route's fixed code. */
export class StepFailure extends Error {
  // Plain fields: the station runs with Node's type stripping, which has no parameter properties.
  readonly reason: string;
  readonly detail?: string;
  constructor(reason: string, message: string, detail?: string) {
    super(message);
    this.reason = reason;
    this.detail = detail;
  }
}
export function fail(reason: string, message: string, detail?: string): never {
  throw new StepFailure(reason, message, detail);
}

export const messageOf = (error: unknown) => errorText(error).split('\n')[0].slice(0, 300);
export const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
export const seconds = (ms: number) => ms >= 60_000 && ms % 60_000 === 0 ? `${ms / 60_000} 分钟` : `${Math.round(ms / 1000)} 秒`;

/** The architecture name of a Linux release asset for this machine, or undefined where none is published. */
export function linuxArch(platform: string, arch: string): string | undefined {
  if (platform !== 'linux') return;
  return arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : undefined;
}

/** A pattern to mask and its replacement. */
export type Mask = readonly [RegExp, string];
/** A URL's credentials (`//user:secret@`). */
export const urlCredentials: Mask = [/(\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1***@'];

/**
 * A tool's output for a failure's detail: ANSI escapes gone (unless `ansi: false`), each path shortened to its label,
 * `masks` applied in order, its last 40 non-empty lines, at most 8000 characters.
 */
export function redactedTail(text: string, masks: readonly Mask[], paths: readonly (readonly [string | undefined, string])[] = [],
  { ansi = true } = {}): string {
  let out = ansi ? stripVTControlCharacters(text) : text;
  for (const [path, label] of paths) if (path && path.length > 1) out = out.replaceAll(path, label);
  for (const [pattern, replacement] of masks) out = out.replace(pattern, replacement);
  return out.split('\n').map(line => line.trimEnd()).filter(Boolean).slice(-40).join('\n').slice(-8000);
}

/** Where a download comes from, as its failures name it. */
export type Origin = {
  /** The host the network reason names (`github.com`). */
  host: string;
  /** Who answered an HTTP error (`GitHub`). */
  name: string;
  /** A size limit, as the page says it. */
  size: (bytes: number) => string;
  /** A stalled download also asks to check the network to `host`. */
  stallHint?: boolean;
};

/** Why a request to `origin` failed, in a sentence the page can show. */
export function networkReason(what: string, error: unknown, timeoutMs: number, host: string): string {
  const failure = error as { name?: string; code?: string; cause?: { code?: string; message?: string } };
  if (failure?.name === 'TimeoutError') return `${what}超过 ${seconds(timeoutMs)}没有完成，已中止。请检查主机到 ${host} 的网络后重试。`;
  const code = failure?.cause?.code ?? failure?.code;
  const known: Record<string, string> = {
    ENOTFOUND: `主机解析不了 ${host} 的地址（DNS）`, EAI_AGAIN: `主机解析不了 ${host} 的地址（DNS）`,
    ECONNREFUSED: '连接被拒绝', ECONNRESET: '连接被重置', ETIMEDOUT: '连接超时', UND_ERR_CONNECT_TIMEOUT: '连接超时',
    UND_ERR_SOCKET: '连接中断', EHOSTUNREACH: '网络不可达', ENETUNREACH: '网络不可达',
  };
  const said = (code && known[code]) ?? (code && /CERT|TLS|SSL/.test(code) ? 'TLS 证书校验失败' : messageOf(failure?.cause ?? error));
  return `${what}失败：${said}${code ? `（${code}）` : ''}。请检查主机网络或代理后重试。`;
}

/** The proxy and CA variables a tool child takes over from the station's environment. */
export const proxyKeys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy', 'ALL_PROXY', 'all_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR'];
/** `env` plus each of `keys` that `base` sets (non-empty). */
export function passEnv(env: NodeJS.ProcessEnv, base: NodeJS.ProcessEnv, keys: readonly string[]): NodeJS.ProcessEnv {
  for (const key of keys) if (base[key]) env[key] = base[key];
  return env;
}

/** A response body whole, or undefined (the body cancelled) once it exceeds `limit` bytes; rejects as the stream does. */
export async function readCapped(body: ReadableStream<Uint8Array> | null, limit: number): Promise<Buffer | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = body?.getReader();
  for (let chunk = await reader?.read(); chunk && !chunk.done; chunk = await reader!.read()) {
    size += chunk.value.byteLength;
    if (size > limit) {
      await reader!.cancel();
      return;
    }
    chunks.push(chunk.value);
  }
  return Buffer.concat(chunks, size);
}

const notHttps = (response: Response, url: string) => !response.ok || !response.body || new URL(response.url || url).protocol !== 'https:';

/** GET `url` (https, redirects followed) whole, at most `limit` bytes; failures are `download-failed`. */
export async function fetchBytes(request: typeof fetch, url: string, origin: Origin, what: string, limit: number, timeoutMs: number,
  signal: AbortSignal): Promise<Buffer> {
  let response: Response;
  try {
    response = await request(url, { redirect: 'follow', signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) });
  } catch (error) {
    if (signal.aborted) throw error;
    fail('download-failed', networkReason(what, error, timeoutMs, origin.host), `地址：${url}\n错误：${messageOf(error)}`);
  }
  if (notHttps(response, url)) {
    await response.body?.cancel();
    fail('download-failed', `${what}失败：${origin.name} 返回 HTTP ${response.status}。`, `地址：${url}`);
  }
  let body: Buffer | undefined;
  try { body = await readCapped(response.body, limit); }
  catch (error) {
    if (signal.aborted) throw error;
    fail('download-failed', networkReason(what, error, timeoutMs, origin.host), `地址：${url}\n错误：${messageOf(error)}`);
  }
  return body ?? fail('download-failed', `${what}失败：内容超过 ${origin.size(limit)}。`, `地址：${url}`);
}

export type DownloadOptions = {
  origin: Origin;
  /** What the file is (`gh`, `Tailscale`): 「下载 <name>」, 「<name> 的安装包」. */
  name: string;
  /** At most this many bytes, by the announced length and by what arrives. */
  limit: number;
  /** The whole download, and the longest wait for the next byte. */
  downloadMs: number;
  stallMs: number;
  signal: AbortSignal;
  /** node:crypto hash names, digested over the file. */
  hashes: readonly string[];
  progress: (received: number, total?: number) => void;
};

/** Downloads `url` (https, redirects followed) to the new file `file` (0600); its digests by hash name and its length. */
export async function download(request: typeof fetch, url: string, file: string,
  { origin, name, limit, downloadMs, stallMs, signal, hashes, progress }: DownloadOptions): Promise<{ digests: Record<string, Buffer>; size: number }> {
  const stall = new AbortController();
  const total = AbortSignal.timeout(downloadMs);
  let timer = setTimeout(() => stall.abort(), stallMs);
  let received = 0;
  let expected: number | undefined;
  const said = () => `已下载 ${megabytes(received)}${expected ? ` / ${megabytes(expected)}` : ''}`;
  try {
    const response = await request(url, { redirect: 'follow', signal: AbortSignal.any([signal, stall.signal, total]) });
    if (notHttps(response, url)) {
      await response.body?.cancel();
      fail('download-failed', `下载 ${name} 失败：${origin.name} 返回 HTTP ${response.status}。`, `地址：${url}`);
    }
    const length = Number(response.headers.get('content-length'));
    if (Number.isSafeInteger(length) && length > 0) expected = length;
    progress(received, expected);
    if ((expected ?? 0) > limit) {
      await response.body!.cancel();
      fail('download-failed', `${name} 的安装包超过 ${megabytes(limit)}，已拒绝下载。`, `地址：${url}`);
    }
    const digests = hashes.map(hash => createHash(hash));
    const out = await open(file, 'wx', 0o600);
    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        clearTimeout(timer);
        timer = setTimeout(() => stall.abort(), stallMs);
        received += chunk.byteLength;
        if (received > limit) fail('download-failed', `${name} 的安装包超过 ${megabytes(limit)}，已停止下载。`, `地址：${url}`);
        for (const digest of digests) digest.update(chunk);
        await out.write(chunk);
        progress(received);
      }
    } finally { await out.close(); }
    return { digests: Object.fromEntries(hashes.map((hash, index) => [hash, digests[index].digest()])), size: received };
  } catch (error) {
    if (error instanceof StepFailure || signal.aborted) throw error;
    const detail = `地址：${url}\n${said()}\n错误：${messageOf(error)}`;
    if (stall.signal.aborted) {
      fail('download-failed', `下载 ${name} 已有 ${seconds(stallMs)}没有收到数据，已中止（${said()}）。` +
        `${origin.stallHint ? `请检查主机到 ${origin.host} 的网络后重试。` : ''}`, detail);
    }
    if (total.aborted) fail('download-failed', `下载 ${name} 超过 ${seconds(downloadMs)}没有完成，已中止（${said()}）。`, detail);
    fail('download-failed', networkReason(`下载 ${name}`, error, downloadMs, origin.host), detail);
  } finally { clearTimeout(timer); }
}

/** A short command's end: its exit (null when it did not exit), its output, and whether its time limit killed it. */
export type Ran = { code: number | null; stdout: string; stderr: string; timedOut: boolean; error?: string };

/** Runs `file` (no shell, cwd `/`), killed with SIGKILL after `timeoutMs`; never rejects. */
export function runFile(file: string, args: string[], { timeoutMs, signal, env, maxBuffer = 64 * 1024 }:
  { timeoutMs: number; signal?: AbortSignal; env: NodeJS.ProcessEnv; maxBuffer?: number }): Promise<Ran> {
  return new Promise(resolve => {
    execFile(file, args, { env, cwd: '/', timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer, signal }, (error, stdout, stderr) => {
      const failed = error as (NodeJS.ErrnoException & { code?: number | string | null; killed?: boolean }) | null;
      resolve({ code: failed ? (typeof failed.code === 'number' ? failed.code : null) : 0, stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''), timedOut: Boolean(failed?.killed && failed.name !== 'AbortError'),
        ...(failed ? { error: messageOf(failed) } : {}) });
    });
  });
}

/** A process's state and start time (fields 3 and 22 of /proc/<pid>/stat); a reused pid has another start time. */
export function processStat(pid: number): { state: string; start: string } | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return { state: fields[0], start: fields[19] };
  } catch { return; }
}

/**
 * Signals the child's process group (its own: spawned detached), else the child alone, while `open`: by default while the
 * child runs. Nothing after (its pid may be reused); a group outlives its leader only while a member is alive, which keeps the id.
 */
export function signalGroup(child: ChildProcess, signal: NodeJS.Signals, open = child.exitCode === null && child.signalCode === null): void {
  if (!child.pid || !open) return;
  try { process.kill(-child.pid, signal); }
  catch {
    try { child.kill(signal); } catch { /* already gone */ }
  }
}

/**
 * A stop for the process group of `child` (spawned detached): SIGTERM, SIGKILL `killMs` later, and a second after that its
 * stdout and stderr are closed. Signals go until close, not only the child's exit: what it left running in the group may still
 * hold the output open. Calling it again repeats SIGTERM and keeps the first deadline.
 */
export function groupStopper(child: ChildProcess, killMs = 2000): () => void {
  let closed = false;
  let killTimer: NodeJS.Timeout | undefined;
  let releaseTimer: NodeJS.Timeout | undefined;
  child.once('close', () => {
    closed = true;
    clearTimeout(killTimer);
    clearTimeout(releaseTimer);
  });
  return () => {
    signalGroup(child, 'SIGTERM', !closed);
    killTimer ??= setTimeout(() => {
      signalGroup(child, 'SIGKILL', !closed);
      // A process that left the group (setsid) is out of reach and may hold the pipes for as long as it lives.
      releaseTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, 1000).unref();
    }, killMs).unref();
  };
}

/**
 * A station that died without closing left the long command `pidFile` records (`{pid, start}`): kills its process
 * group (or it alone) when the pid still is that process, removes the file, and answers the pid it killed.
 */
export function reapRecorded(pidFile: string): number | undefined {
  let saved: Record<string, unknown> | undefined;
  try { saved = record(JSON.parse(readFileSync(pidFile, 'utf8'))); }
  catch { /* none, or unreadable: nothing to kill */ }
  rmSync(pidFile, { force: true });
  const pid = saved?.pid;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 1 || typeof saved?.start !== 'string' ||
      processStat(pid)?.start !== saved.start) return;
  try { process.kill(-pid, 'SIGKILL'); }
  catch {
    try { process.kill(pid, 'SIGKILL'); } catch { /* gone meanwhile */ }
  }
  return pid;
}

/** A long command's end: as Ran, plus its signal, stdout and stderr interleaved (`output`), and an output overflow. */
export type Long = { code: number | null; signal?: string | null; error?: string; stdout: string; output: string; timedOut: boolean; overflow: boolean };

export type LongOptions = {
  env: NodeJS.ProcessEnv;
  /**
   * Cancels the command: SIGTERM to its group, SIGKILL two seconds later, whether or not its first process still runs; a second
   * after that it no longer waits for its output to close.
   */
  signal: AbortSignal;
  timeoutMs: number;
  /** Output beyond this many characters stops the command. */
  maxOutput: number;
  /** Where its pid and start time are kept while it runs, and the log line when they cannot be. */
  pidFile: string;
  pidFileError: string;
  onOutput: (stdout: string, output: string) => void;
  /** The directory it runs in (`/` when not given). */
  cwd?: string;
};

/**
 * Runs `file` in its own process group (cwd `/` unless given, no stdin), its pid recorded in `pidFile`, until it exits; stopped on
 * `signal`, after `timeoutMs` and when its output exceeds `maxOutput`.
 */
export async function runLong(file: string, args: string[], { env, signal, timeoutMs, maxOutput, pidFile, pidFileError, onOutput,
  cwd = '/' }: LongOptions): Promise<Long> {
  signal.throwIfAborted();
  const child = spawn(file, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const exited = new Promise<{ code: number | null; signal?: string | null; error?: string }>(resolve => {
    child.once('error', error => resolve({ code: null, error: messageOf(error) }));
    child.once('close', (code, end) => resolve({ code, signal: end }));
  });
  const start = child.pid ? processStat(child.pid)?.start : undefined;
  if (start) {
    try { writeFileSync(pidFile, `${JSON.stringify({ pid: child.pid, start })}\n`, { mode: 0o600 }); }
    catch (error) { console.warn(`${pidFileError}：${messageOf(error)}`); }
  }
  let stdout = '';
  let output = '';
  let overflow = false;
  let timedOut = false;
  const stop = groupStopper(child);
  const take = (out: boolean) => (chunk: string) => {
    if (output.length + chunk.length > maxOutput) {
      overflow = true;
      stop();
      return;
    }
    output += chunk;
    if (out) stdout += chunk;
    onOutput(stdout, output);
  };
  child.stdout!.setEncoding('utf8').on('data', take(true));
  child.stderr!.setEncoding('utf8').on('data', take(false));
  const limit = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
  signal.addEventListener('abort', stop, { once: true });
  try {
    const end = await exited;
    return { ...end, stdout, output, timedOut, overflow };
  } finally {
    clearTimeout(limit);
    signal.removeEventListener('abort', stop);
    rmSync(pidFile, { force: true });
  }
}
