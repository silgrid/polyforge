import { object as record } from '@polyforge/contract';
import { createHash } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { StepFailure, readCapped, messageOf, parseProcStat, redactedTail, urlCredentials, type Mask, spawnGrouped } from '@polyforge/kernel';
export { redactedTail, urlCredentials, type Mask };

// Shared by the host's on-demand tool installs and its long checks. A long command runs in its own process group with
// its pid recorded, so the next station can kill a leftover.

export function fail(reason: string, message: string, detail?: string): never {
  throw new StepFailure(reason, message, detail);
}

export const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
export const seconds = (ms: number) => ms >= 60_000 && ms % 60_000 === 0 ? `${ms / 60_000} 分钟` : `${Math.round(ms / 1000)} 秒`;

/** As a gh release asset names it; undefined where none is installed. */
export function releaseTarget(platform: string, arch: string): string | undefined {
  if (platform === 'darwin') return arch === 'arm64' ? 'macOS_arm64' : undefined;
  if (platform !== 'linux') return;
  return arch === 'x64' ? 'linux_amd64' : arch === 'arm64' ? 'linux_arm64' : undefined;
}

/** As a download's failures name it. */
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

/** One sentence for the page. */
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

export const proxyKeys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy', 'ALL_PROXY', 'all_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR'];
/** Adds each of `keys` that `base` sets to a non-empty value. */
export function passEnv(env: NodeJS.ProcessEnv, base: NodeJS.ProcessEnv, keys: readonly string[]): NodeJS.ProcessEnv {
  for (const key of keys) if (base[key]) env[key] = base[key];
  return env;
}

const notHttps = (response: Response, url: string) => !response.ok || !response.body || new URL(response.url || url).protocol !== 'https:';

/** https only, redirects followed, at most `limit` bytes. Failures are `download-failed`. */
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
  /** Such as `gh`: 「下载 <name>」, 「<name> 的安装包」. */
  name: string;
  /** Checked against the announced length and against what arrives. */
  limit: number;
  /** The whole download, and the longest wait for the next byte. */
  downloadMs: number;
  stallMs: number;
  signal: AbortSignal;
  /** node:crypto hash names. */
  hashes: readonly string[];
  progress: (received: number, total?: number) => void;
};

/** https only, redirects followed; `file` is new, mode 0600. Digests are by hash name. */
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

/**
 * For a station that died without closing: kills the process group `pidFile` records when the pid still is that process
 * (same start time), and removes the file. Answers the pid it killed.
 */
export function reapRecorded(pidFile: string): number | undefined {
  let saved: Record<string, unknown> | undefined;
  try { saved = record(JSON.parse(readFileSync(pidFile, 'utf8'))); }
  catch { /* none, or unreadable: nothing to kill */ }
  rmSync(pidFile, { force: true });
  const pid = saved?.pid;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 1 || typeof saved?.start !== 'string' ||
      procStat(pid)?.start !== saved.start) return;
  try { process.kill(-pid, 'SIGKILL'); }
  catch {
    try { process.kill(pid, 'SIGKILL'); } catch { /* gone meanwhile */ }
  }
  return pid;
}

/** `output` is stdout and stderr interleaved. */
export type Long = { code: number | null; signal?: string | null; error?: string; stdout: string; output: string; timedOut: boolean; overflow: boolean };

export type LongOptions = {
  env: NodeJS.ProcessEnv;
  /**
   * SIGTERM to the group, SIGKILL two seconds later whether or not its first process still runs; a second after that it
   * stops waiting for the output to close.
   */
  signal: AbortSignal;
  timeoutMs: number;
  /** In characters; more stops the command. */
  maxOutput: number;
  /** Where its pid and start time are kept while it runs, and the log line when they cannot be. */
  pidFile: string;
  pidFileError: string;
  onOutput: (stdout: string, output: string) => void;
  cwd?: string;
};

/** In its own process group, without stdin. */
export async function runLong(file: string, args: string[], { env, signal, timeoutMs, maxOutput, pidFile, pidFileError, onOutput,
  cwd = '/' }: LongOptions): Promise<Long> {
  signal.throwIfAborted();
  const run = spawnGrouped(file, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'], timeoutMs, killMs: 2000 });
  const start = run.child.pid ? procStat(run.child.pid)?.start : undefined;
  if (start) {
    try { writeFileSync(pidFile, `${JSON.stringify({ pid: run.child.pid, start })}\n`, { mode: 0o600 }); }
    catch (error) { console.warn(`${pidFileError}：${messageOf(error)}`); }
  }
  let stdout = '';
  let output = '';
  let overflow = false;
  const take = (out: boolean) => (chunk: string) => {
    if (output.length + chunk.length > maxOutput) {
      overflow = true;
      run.stop();
      return;
    }
    output += chunk;
    if (out) stdout += chunk;
    onOutput(stdout, output);
  };
  run.child.stdout!.setEncoding('utf8').on('data', take(true));
  run.child.stderr!.setEncoding('utf8').on('data', take(false));
  signal.addEventListener('abort', run.stop, { once: true });
  try {
    const end = await run.ended;
    return { ...(end.error !== undefined ? { code: null, error: messageOf(end.error) } : { code: end.code, signal: end.signal }),
      stdout, output, timedOut: run.timedOut, overflow };
  } finally {
    signal.removeEventListener('abort', run.stop);
    rmSync(pidFile, { force: true });
  }
}

export function procStat(pid: number) {
  try { return parseProcStat(readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return null; }
}
