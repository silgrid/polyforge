import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { contains } from './config.ts';
import { HttpError, json, readJson, record } from './http.ts';
import type { RouteHandler } from './workspace-index.ts';

// Settings → 常规 → GitHub: the host's gh and its github.com login. gh is installed on demand as the one file
// ~/.local/bin/gh (on the image's PATH, so the browser terminal, the pf daemon and the work-item steps find the same
// gh) from the official cli/cli release tarball, checked against that release's checksums file. The login is GitHub's
// device flow, `gh auth login --web`: gh prints a one-time code and https://github.com/login/device, the page shows
// both, and gh polls GitHub until the owner authorized it. Then `gh auth setup-git` makes git's HTTPS credentials come
// from gh. gh keeps the token where gh's own lookup puts it (GH_CONFIG_DIR, else $XDG_CONFIG_HOME/gh, else
// ~/.config/gh) — the service passes those variables on as they are, so every gh of the host (terminal, daemon, steps,
// git's credential helper) shares one login; all of them lie on the data volume. Steps may use this login; the AIHub
// credentials stay theirs to never see.
// One install or login runs at a time per host. A login's gh runs in its own process group and is killed on cancel,
// after 16 minutes (GitHub's device codes live 15) and when the station closes; its pid and start time sit in
// <state>/github-login.json, so a station that died without closing kills the leftover gh at its next start.

const route = '/api/settings/github';
const host = 'github.com';
const deviceUrl = 'https://github.com/login/device';
const releases = 'https://github.com/cli/cli/releases';
/** The first gh with `gh auth status --json` (release notes of v2.81.0). */
export const minimumGhVersion = '2.81.0';
const deviceCodeMs = 15 * 60_000;
const keepFinishedMs = 10 * 60_000;
const accountTtlMs = 30_000;
const maxChecksumsBytes = 64 * 1024;
const maxTarballBytes = 200 * 1024 * 1024;
const maxOutputBytes = 64 * 1024;
const pidFileName = 'github-login.json';
const scratchPrefix = '.pf-gh-';

/**
 * How long each step may take. A slow link to GitHub gets 30 minutes for the tarball (≈15 MB), as long as data keeps
 * coming: two minutes without a byte stop it.
 */
export type GitHubTimeouts = {
  resolveMs: number; checksumsMs: number; downloadMs: number; stallMs: number; extractMs: number; probeMs: number;
  loginMs: number; commandMs: number; statusMs: number; codeWaitMs: number;
};
const defaultTimeouts: GitHubTimeouts = {
  resolveMs: 60_000, checksumsMs: 120_000, downloadMs: 30 * 60_000, stallMs: 120_000, extractMs: 120_000, probeMs: 30_000,
  loginMs: 16 * 60_000, commandMs: 30_000, statusMs: 25_000, codeWaitMs: 20_000,
};

export type GhState =
  | { state: 'missing' }
  | { state: 'ready'; version: string }
  | { state: 'outdated'; version: string; minimum: string }
  | { state: 'broken'; error: string };
/** `git`: git's HTTPS credentials for github.com come from gh (`gh auth setup-git` ran). */
export type GitHubAccount =
  | { state: 'signed-in'; login: string; scopes: string[]; gitProtocol?: string; git: boolean }
  | { state: 'signed-out' }
  | { state: 'error'; login?: string; error: string; git?: boolean };
type Step = 'resolve' | 'download' | 'verify' | 'extract' | 'check' | 'start' | 'authorize' | 'configure';
type JobState = 'running' | 'done' | 'failed' | 'cancelled';
type Job = {
  id: string; kind: 'install' | 'login'; state: JobState; step: Step;
  started: number; ended?: number;
  version?: string; received?: number; total?: number;
  code?: string; codeAt?: number;
  error?: string; detail?: string;
  abort: AbortController;
  done?: Promise<void>;
};

class StepFailure extends Error {
  // A plain field: the station runs with Node's type stripping, which has no parameter properties.
  readonly detail?: string;
  constructor(message: string, detail?: string) {
    super(message);
    this.detail = detail;
  }
}
function fail(message: string, detail?: string): never {
  throw new StepFailure(message, detail);
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error)).split('\n')[0].slice(0, 300);
const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const seconds = (ms: number) => ms >= 60_000 && ms % 60_000 === 0 ? `${ms / 60_000} 分钟` : `${Math.round(ms / 1000)} 秒`;

function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let index = 0; index < 3; index++) if (left[index] !== right[index]) return left[index] - right[index];
  return 0;
}

/** The architecture part of gh's release asset names, or undefined where gh publishes no Linux tarball for it. */
function releaseArch(platform: string, arch: string): string | undefined {
  if (platform !== 'linux') return;
  return arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : undefined;
}

/**
 * gh's output for a failure's detail: ANSI escapes gone, HOME shortened, anything token-like masked (GitHub's token
 * prefixes, a URL's credentials, a long value after Bearer, Basic or token — gh's own 「OAuth token: HTTP 404」 stays),
 * its last 40 lines.
 */
function cleanOutput(text: string, home: string): string {
  let out = stripVTControlCharacters(text);
  if (home.length > 1) out = out.replaceAll(home, '~');
  out = out.replace(/\b(gh[opsur]_)[A-Za-z0-9_]{8,}/g, '$1***').replace(/\bgithub_pat_[A-Za-z0-9_]{8,}/g, 'github_pat_***')
    .replace(/(\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1***@')
    .replace(/(\bBearer|\bBasic|token)([\s:=]+)[A-Za-z0-9._~+/=-]{20,}/gi, '$1$2***');
  return out.split('\n').map(line => line.trimEnd()).filter(Boolean).slice(-40).join('\n').slice(-8000);
}
/** The last line gh wrote, for a one-line reason. */
const lastLine = (text: string, home: string) => cleanOutput(text, home).split('\n').at(-1)?.slice(0, 240).replace(/[.。]+$/, '') ?? '';

/** Why a request to GitHub failed, in a sentence the page can show. */
function networkReason(what: string, error: unknown, timeoutMs: number): string {
  const failure = error as { name?: string; code?: string; cause?: { code?: string; message?: string } };
  if (failure?.name === 'TimeoutError') return `${what}超过 ${seconds(timeoutMs)}没有完成，已中止。请检查主机到 github.com 的网络后重试。`;
  const code = failure?.cause?.code ?? failure?.code;
  const known: Record<string, string> = {
    ENOTFOUND: '主机解析不了 github.com 的地址（DNS）', EAI_AGAIN: '主机解析不了 github.com 的地址（DNS）',
    ECONNREFUSED: '连接被拒绝', ECONNRESET: '连接被重置', ETIMEDOUT: '连接超时', UND_ERR_CONNECT_TIMEOUT: '连接超时',
    UND_ERR_SOCKET: '连接中断', EHOSTUNREACH: '网络不可达', ENETUNREACH: '网络不可达',
  };
  const said = (code && known[code]) ?? (code && /CERT|TLS|SSL/.test(code) ? 'TLS 证书校验失败' : messageOf(failure?.cause ?? error));
  return `${what}失败：${said}${code ? `（${code}）` : ''}。请检查主机网络或代理后重试。`;
}

/** The start time of a process (field 22 of /proc/<pid>/stat), which tells a reused pid from the one recorded. */
function processStart(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  } catch { return; }
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try { process.kill(-child.pid, signal); }
  catch {
    try { child.kill(signal); } catch { /* already gone */ }
  }
}

type Ran = { code: number | null; stdout: string; stderr: string; timedOut: boolean; error?: string };

export type GitHubOptions = {
  /** The station's state directory: <state>/github-login.json records a running login's gh. */
  state: string;
  /** The workstation root: ~/.local must lie outside it (session tools write there). */
  workspace: string;
  /** An outdated Mac app or image (station-preflight.ts): HOME is off the data volume, so nothing is installed or stored. */
  stationIssue?: string;
  home?: string;
  /** The environment gh's lookup and proxy variables come from. */
  env?: NodeJS.ProcessEnv;
  request?: typeof fetch;
  timeouts?: Partial<GitHubTimeouts>;
  platform?: NodeJS.Platform;
  arch?: string;
};

export function createGitHub({ state, workspace, stationIssue, home = homedir(), env: baseEnv = process.env, request = fetch,
  timeouts: overrides = {}, platform = process.platform, arch: nodeArch = process.arch }: GitHubOptions) {
  const timeouts = { ...defaultTimeouts, ...overrides };
  const prefix = join(home, '.local');
  const ghPath = join(prefix, 'bin', 'gh');
  const pidFile = join(state, pidFileName);
  const arch = releaseArch(platform, nodeArch);
  const env: NodeJS.ProcessEnv = {
    HOME: home, PATH: `${join(prefix, 'bin')}:/usr/local/bin:/usr/bin:/bin`, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TERM: 'dumb',
    NO_COLOR: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_NO_EXTENSION_UPDATE_NOTIFIER: '1', GH_PROMPT_DISABLED: '1',
    GH_SPINNER_DISABLED: '1', BROWSER: '/bin/false', GH_BROWSER: '/bin/false',
  };
  for (const key of ['GH_CONFIG_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'TMPDIR',
    'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy', 'ALL_PROXY', 'all_proxy',
    'SSL_CERT_FILE', 'SSL_CERT_DIR']) {
    const value = baseEnv[key];
    if (value) env[key] = value;
  }
  const configDir = env.GH_CONFIG_DIR || (env.XDG_CONFIG_HOME ? join(env.XDG_CONFIG_HOME, 'gh') : join(home, '.config', 'gh'));
  const shown = (path: string) => path === home ? '~' : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
  const closing = new AbortController();
  let job: Job | undefined;
  let quick: Promise<unknown> | undefined;
  let probe: { key: string; result: Promise<GhState> } | undefined;
  let account: { key: string; at: number; value: GitHubAccount } | undefined;
  let accountRead: { key: string; result: Promise<GitHubAccount> } | undefined;

  /** Why this host cannot install gh or log in, if it cannot. */
  function issue(): string | undefined {
    if (stationIssue) return stationIssue;
    if (!arch) return `此主机平台（${platform}/${nodeArch}）没有可安装的 gh。`;
    if (!isAbsolute(home) || contains(workspace, prefix) || contains(prefix, workspace)) return 'gh 的安装目录 ~/.local 必须在工作空间之外。';
  }

  // A station that died without closing left these behind: the login's gh and an install's scratch directory.
  function reapLeftovers(): void {
    let saved: Record<string, unknown> | undefined;
    try { saved = record(JSON.parse(readFileSync(pidFile, 'utf8'))); }
    catch { /* none, or unreadable: nothing to kill */ }
    const pid = saved?.pid;
    if (typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 1 && typeof saved?.start === 'string' && processStart(pid) === saved.start) {
      try { process.kill(-pid, 'SIGKILL'); }
      catch {
        try { process.kill(pid, 'SIGKILL'); } catch { /* gone meanwhile */ }
      }
      console.warn(`[github] 结束了上次主机进程留下的 gh auth login（pid ${pid}）。`);
    }
    rmSync(pidFile, { force: true });
    try {
      for (const name of readdirSync(prefix)) {
        if (name.startsWith(scratchPrefix)) rmSync(join(prefix, name), { recursive: true, force: true });
      }
    } catch { /* no ~/.local yet */ }
  }
  reapLeftovers();

  function run(file: string, args: string[], timeoutMs: number, signal?: AbortSignal): Promise<Ran> {
    return new Promise(resolve => {
      execFile(file, args, {
        env, cwd: '/', timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: maxOutputBytes,
        signal: signal ? AbortSignal.any([signal, closing.signal]) : closing.signal,
      }, (error, stdout, stderr) => {
        const failed = error as (NodeJS.ErrnoException & { code?: number | string | null; killed?: boolean }) | null;
        resolve({ code: failed ? (typeof failed.code === 'number' ? failed.code : null) : 0, stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''), timedOut: Boolean(failed?.killed && failed.name !== 'AbortError'),
          ...(failed ? { error: messageOf(failed) } : {}) });
      });
    });
  }

  /** Why a short gh or git command failed, in one line, and its cleaned output for the detail. */
  function commandFailure(command: string, ran: Ran, timeoutMs: number): { reason: string; detail: string } {
    const output = cleanOutput(`${ran.stdout}\n${ran.stderr}`, home);
    const said = lastLine(`${ran.stdout}\n${ran.stderr}`, home);
    const reason = ran.timedOut ? `「${command}」超过 ${seconds(timeoutMs)}没有结束`
      : ran.code !== null ? `「${command}」失败（退出码 ${ran.code}）${said ? `：${said}` : ''}`
      : `无法运行「${command}」：${ran.error ?? '未知原因'}`;
    return { reason, detail: [`命令：${command}`, ...(ran.error ? [`错误：${cleanOutput(ran.error, home)}`] : []),
      ...(output ? ['--- 输出末尾 ---', output] : [])].join('\n') };
  }

  /** ~/.local/bin/gh: missing, its version, or why it does not answer. Probed once per file revision. */
  function ghState(): Promise<GhState> {
    let info;
    try { info = statSync(ghPath); }
    catch { return Promise.resolve({ state: 'missing' }); }
    if (!info.isFile()) return Promise.resolve({ state: 'broken', error: '~/.local/bin/gh 不是可执行文件。' });
    const key = `${info.ino}:${info.mtimeMs}:${info.size}:${info.mode}`;
    if (probe?.key !== key) {
      const result = run(ghPath, ['--version'], timeouts.probeMs).then((ran): GhState => {
        const version = /^gh version (\d+\.\d+\.\d+)\b/m.exec(ran.stdout)?.[1];
        if (!version) {
          if (probe?.key === key) probe = undefined;
          return { state: 'broken', error: `~/.local/bin/gh ${commandFailure('gh --version', ran, timeouts.probeMs).reason.replace(/^「gh --version」/, '运行「gh --version」')}。` };
        }
        return compareVersions(version, minimumGhVersion) < 0 ? { state: 'outdated', version, minimum: minimumGhVersion } : { state: 'ready', version };
      });
      probe = { key, result };
    }
    return probe.result;
  }

  async function gitConfigured(): Promise<boolean> {
    const ran = await run('git', ['config', '--global', '--get-all', `credential.https://${host}.helper`], timeouts.commandMs);
    return ran.code === 0 && ran.stdout.split('\n').some(line => /^!.*\bgh auth git-credential$/.test(line.trim()));
  }

  /** The github.com login `gh auth status --json hosts` reports (it asks GitHub whether the token still works). */
  async function readAccount(): Promise<GitHubAccount> {
    const ran = await run(ghPath, ['auth', 'status', '--json', 'hosts', '--hostname', host], timeouts.statusMs);
    if (ran.code !== 0) return { state: 'error', error: `无法读取 gh 的登录状态：${commandFailure('gh auth status', ran, timeouts.statusMs).reason}。` };
    let entries: unknown;
    try { entries = record(record(JSON.parse(ran.stdout))?.hosts)?.[host]; }
    catch { return { state: 'error', error: 'gh auth status 的输出不是预期的 JSON。' }; }
    if (entries === undefined || (Array.isArray(entries) && !entries.length)) return { state: 'signed-out' };
    const rows = Array.isArray(entries) ? entries.map(record).filter(row => row !== undefined) : [];
    const active = rows.find(row => row.active === true) ?? rows[0];
    const login = typeof active?.login === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.[\]-]{0,99}$/.test(active.login) ? active.login : undefined;
    if (!active || !login) return { state: 'error', error: 'gh auth status 没有报告 github.com 的账号。' };
    const git = await gitConfigured();
    if (active.state !== 'success') {
      const said = typeof active.error === 'string' ? cleanOutput(active.error, home).replaceAll('\n', ' ').slice(0, 240) : '';
      return { state: 'error', login, git, error: active.state === 'timeout' ? '向 GitHub 核实登录超时，请检查主机网络。'
        : `GitHub 不再接受这个登录${said ? `：${said}` : ''}。请重新登录。` };
    }
    const scopes = typeof active.scopes === 'string'
      ? active.scopes.split(',').map(scope => scope.trim().replace(/^'|'$/g, '')).filter(scope => /^[A-Za-z0-9:_-]{1,64}$/.test(scope)) : [];
    return { state: 'signed-in', login, scopes, git,
      ...(typeof active.gitProtocol === 'string' && /^(https|ssh)$/.test(active.gitProtocol) ? { gitProtocol: active.gitProtocol } : {}) };
  }

  function accountFor(fresh: boolean): Promise<GitHubAccount> {
    const key = probe?.key ?? '';
    if (!fresh && account?.key === key && performance.now() - account.at < accountTtlMs) return Promise.resolve(account.value);
    if (accountRead?.key === key) return accountRead.result;
    const result = readAccount().then(value => {
      if (accountRead?.result === result) {
        accountRead = undefined;
        account = { key, at: performance.now(), value };
      }
      return value;
    });
    accountRead = { key, result };
    return result;
  }

  function forgetAccount(): void {
    account = undefined;
    accountRead = undefined;
  }

  function view(current: Job) {
    const now = performance.now();
    const showCode = Boolean(current.state === 'running' && current.step === 'authorize' && current.code && current.codeAt !== undefined);
    return {
      id: current.id, kind: current.kind, state: current.state, step: current.step,
      elapsedMs: Math.round((current.ended ?? now) - current.started),
      ...(current.version && { version: current.version }),
      ...(current.received !== undefined && { download: { received: current.received, ...(current.total && { total: current.total }) } }),
      ...(showCode && { code: current.code, url: deviceUrl, expiresInMs: Math.max(0, Math.round(current.codeAt! + deviceCodeMs - now)) }),
      ...(current.error && { error: current.error }),
      ...(current.detail && { detail: current.detail }),
    };
  }

  async function status(fresh = false) {
    const gh = await ghState();
    if (job?.ended !== undefined && performance.now() - job.ended > keepFinishedMs) job = undefined;
    const running = job?.state === 'running';
    // A job in progress changes what gh would say; the page reads the account again once it ended.
    const known = gh.state === 'ready' ? (running ? account?.value : await accountFor(fresh)) : undefined;
    const refused = issue();
    return {
      gh, location: '~/.local/bin/gh', configDir: shown(configDir),
      ...(known && { account: known }),
      ...(job && { job: view(job) }),
      ...(refused && { issue: refused }),
    };
  }

  /** GET <url> (https, redirects followed) as text, at most `limit` bytes. */
  async function fetchText(url: string, what: string, limit: number, timeoutMs: number, signal: AbortSignal): Promise<string> {
    let response: Response;
    try {
      response = await request(url, { redirect: 'follow', signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) });
    } catch (error) {
      if (signal.aborted) throw error;
      fail(networkReason(what, error, timeoutMs), `地址：${url}\n错误：${messageOf(error)}`);
    }
    if (!response.ok || !response.body || new URL(response.url || url).protocol !== 'https:') {
      await response.body?.cancel();
      fail(`${what}失败：GitHub 返回 HTTP ${response.status}。`, `地址：${url}`);
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        size += chunk.byteLength;
        if (size > limit) fail(`${what}失败：内容超过 ${limit / 1024} KiB。`, `地址：${url}`);
        chunks.push(chunk);
      }
    } catch (error) {
      if (error instanceof StepFailure || signal.aborted) throw error;
      fail(networkReason(what, error, timeoutMs), `地址：${url}\n错误：${messageOf(error)}`);
    }
    return Buffer.concat(chunks, size).toString('utf8');
  }

  /** The newest gh release: github.com/cli/cli/releases/latest redirects to its tag (no API rate limit). */
  async function latestVersion(signal: AbortSignal): Promise<string> {
    const url = `${releases}/latest`;
    let response: Response;
    try {
      response = await request(url, { redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(timeouts.resolveMs)]) });
    } catch (error) {
      if (signal.aborted) throw error;
      fail(networkReason('查询 gh 的最新版本', error, timeouts.resolveMs), `地址：${url}\n错误：${messageOf(error)}`);
    }
    await response.body?.cancel();
    const location = response.headers.get('location') ?? '';
    let version: string | undefined;
    try { version = /^\/cli\/cli\/releases\/tag\/v(\d{1,4}\.\d{1,4}\.\d{1,4})$/.exec(new URL(location, url).pathname)?.[1]; }
    catch { version = undefined; }
    if (response.status < 300 || response.status > 399 || !version) {
      fail(`没能从 GitHub 读出 gh 的最新版本（HTTP ${response.status}）。`, `地址：${url}\n跳转：${location.slice(0, 200) || '（无）'}`);
    }
    return version;
  }

  /** Downloads `url` to `file` (https, redirects followed) with the job's progress; its sha256 in hex. */
  async function download(url: string, file: string, current: Job): Promise<string> {
    const { signal } = current.abort;
    const stall = new AbortController();
    const total = AbortSignal.timeout(timeouts.downloadMs);
    let timer = setTimeout(() => stall.abort(), timeouts.stallMs);
    const progress = () => `已下载 ${megabytes(current.received ?? 0)}${current.total ? ` / ${megabytes(current.total)}` : ''}`;
    try {
      const response = await request(url, { redirect: 'follow', signal: AbortSignal.any([signal, stall.signal, total]) });
      if (!response.ok || !response.body || new URL(response.url || url).protocol !== 'https:') {
        await response.body?.cancel();
        fail(`下载 gh 失败：GitHub 返回 HTTP ${response.status}。`, `地址：${url}`);
      }
      const length = Number(response.headers.get('content-length'));
      if (Number.isSafeInteger(length) && length > 0) current.total = length;
      if ((current.total ?? 0) > maxTarballBytes) {
        await response.body.cancel();
        fail(`gh 的安装包超过 ${megabytes(maxTarballBytes)}，已拒绝下载。`, `地址：${url}`);
      }
      const hash = createHash('sha256');
      const out = await open(file, 'wx', 0o600);
      try {
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
          clearTimeout(timer);
          timer = setTimeout(() => stall.abort(), timeouts.stallMs);
          current.received = (current.received ?? 0) + chunk.byteLength;
          if (current.received > maxTarballBytes) fail(`gh 的安装包超过 ${megabytes(maxTarballBytes)}，已停止下载。`, `地址：${url}`);
          hash.update(chunk);
          await out.write(chunk);
        }
      } finally { await out.close(); }
      return hash.digest('hex');
    } catch (error) {
      if (error instanceof StepFailure || signal.aborted) throw error;
      const detail = `地址：${url}\n${progress()}\n错误：${messageOf(error)}`;
      if (stall.signal.aborted) {
        fail(`下载 gh 已有 ${seconds(timeouts.stallMs)}没有收到数据，已中止（${progress()}）。请检查主机到 github.com 的网络后重试。`, detail);
      }
      if (total.aborted) fail(`下载 gh 超过 ${seconds(timeouts.downloadMs)}没有完成，已中止（${progress()}）。`, detail);
      fail(networkReason('下载 gh', error, timeouts.downloadMs), detail);
    } finally { clearTimeout(timer); }
  }

  /** Installs the newest gh release as ~/.local/bin/gh: download, checksum, extract, version check, then one rename. */
  async function install(current: Job): Promise<void> {
    const { signal } = current.abort;
    current.step = 'resolve';
    const version = await latestVersion(signal);
    current.version = version;
    const asset = `gh_${version}_linux_${arch}.tar.gz`;
    const base = `${releases}/download/v${version}`;
    current.step = 'download';
    current.received = 0;
    const sums = await fetchText(`${base}/gh_${version}_checksums.txt`, '下载 gh 的校验和文件', maxChecksumsBytes, timeouts.checksumsMs, signal);
    const expected = sums.split('\n').map(line => /^([0-9a-f]{64})\s+\*?(\S+)\s*$/.exec(line.trim()))
      .find(match => match?.[2] === asset)?.[1];
    if (!expected) fail(`gh ${version} 的校验和文件里没有 ${asset}，已拒绝安装。`, `地址：${base}/gh_${version}_checksums.txt`);
    await mkdir(join(prefix, 'bin'), { recursive: true, mode: 0o755 })
      .catch(error => fail(`无法创建 ~/.local/bin：${cleanOutput(messageOf(error), home)}`));
    // Next to ~/.local/bin, so the checked binary moves into place with one rename on the same file system.
    const scratch = await mkdtemp(join(prefix, scratchPrefix)).catch(error => fail(`无法创建临时目录：${cleanOutput(messageOf(error), home)}`));
    try {
      const tarball = join(scratch, asset);
      const actual = await download(`${base}/${asset}`, tarball, current);
      current.step = 'verify';
      if (actual !== expected) {
        fail(`${asset} 与 GitHub 官方校验和不一致，已拒绝安装。`, `地址：${base}/${asset}\n期望 sha256：${expected}\n实际 sha256：${actual}`);
      }
      current.step = 'extract';
      const member = `gh_${version}_linux_${arch}/bin/gh`;
      const extracted = await run('tar', ['-xzf', tarball, '-C', scratch, '--no-same-owner', member], timeouts.extractMs, signal);
      signal.throwIfAborted();
      if (extracted.code !== 0) {
        const { reason, detail } = commandFailure(`tar -xzf ${asset}`, extracted, timeouts.extractMs);
        fail(`解压 gh 失败：${reason.replaceAll(scratch, '<临时目录>')}。`, detail.replaceAll(scratch, '<临时目录>'));
      }
      const binary = join(scratch, member);
      if (!(await lstat(binary).catch(() => undefined))?.isFile()) fail(`${asset} 里没有 ${member}。`);
      await chmod(binary, 0o755);
      current.step = 'check';
      const checked = await run(binary, ['--version'], timeouts.probeMs, signal);
      signal.throwIfAborted();
      const reported = /^gh version (\d+\.\d+\.\d+)\b/m.exec(checked.stdout)?.[1];
      if (reported !== version) {
        const { reason, detail } = commandFailure('gh --version', checked, timeouts.probeMs);
        fail(reported ? `下载的 gh 报告版本 ${reported}，不是 ${version}，已拒绝安装。` : `下载的 gh 不能运行：${reason}。`, detail);
      }
      await rename(binary, ghPath).catch(error => fail(`无法放置 ~/.local/bin/gh：${cleanOutput(messageOf(error), home)}`));
      probe = undefined;
      forgetAccount();
      console.warn(`[github] 已安装 gh ${version}（~/.local/bin/gh）。`);
    } finally {
      await rm(scratch, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** `gh auth login --web` until the owner authorized the device code, then `gh auth setup-git`. */
  async function login(current: Job): Promise<void> {
    const { signal } = current.abort;
    if ((await ghState()).state !== 'ready') await install(current);
    signal.throwIfAborted();
    current.step = 'start';
    current.received = undefined;
    current.total = undefined;
    const args = ['auth', 'login', '--hostname', host, '--git-protocol', 'https', '--web', '--insecure-storage'];
    const child = spawn(ghPath, args, { env, cwd: '/', stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const exited = new Promise<{ code: number | null; signal?: string | null; error?: string }>(resolve => {
      child.once('error', error => resolve({ code: null, error: messageOf(error) }));
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    if (child.pid) {
      const start = processStart(child.pid);
      if (start) {
        try { writeFileSync(pidFile, `${JSON.stringify({ pid: child.pid, start })}\n`, { mode: 0o600 }); }
        catch (error) { console.warn(`[github] 无法记录 gh 登录进程：${messageOf(error)}`); }
      }
    }
    let output = '';
    let overflow = false;
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    const stop = () => {
      signalGroup(child, 'SIGTERM');
      killTimer ??= setTimeout(() => signalGroup(child, 'SIGKILL'), 2000);
    };
    const take = (chunk: string) => {
      if (output.length + chunk.length > maxOutputBytes) {
        overflow = true;
        stop();
        return;
      }
      output += chunk;
      if (current.code) return;
      const text = stripVTControlCharacters(output);
      const code = /one-time code: ([A-Z0-9]{4}-[A-Z0-9]{4})\b/.exec(text)?.[1];
      // Only GitHub's own device page is ever shown; gh names no other URL in this flow.
      if (code && text.includes(deviceUrl)) {
        current.code = code;
        current.codeAt = performance.now();
        current.step = 'authorize';
      }
    };
    child.stdout!.setEncoding('utf8').on('data', take);
    child.stderr!.setEncoding('utf8').on('data', take);
    const limit = setTimeout(() => { timedOut = true; stop(); }, timeouts.loginMs);
    signal.addEventListener('abort', stop, { once: true });
    let end: Awaited<typeof exited>;
    try { end = await exited; }
    finally {
      clearTimeout(limit);
      clearTimeout(killTimer);
      signal.removeEventListener('abort', stop);
      rmSync(pidFile, { force: true });
      current.code = undefined;
    }
    signal.throwIfAborted();
    const detail = () => [`命令：gh ${args.join(' ')}`, '--- 输出末尾 ---', cleanOutput(output, home)].join('\n');
    if (timedOut) fail(`登录超过 ${seconds(timeouts.loginMs)}没有完成，验证码已过期，已中止。请重新登录。`, detail());
    if (overflow) fail('gh auth login 的输出超出上限，已中止。', detail());
    if (end.code !== 0) {
      const said = lastLine(output, home);
      fail(end.error ? `gh auth login 无法启动：${cleanOutput(end.error, home)}` : end.code === null ? `gh auth login 被信号 ${end.signal ?? '（未知）'} 结束。`
        : `GitHub 登录没有完成（gh 退出码 ${end.code}）${said ? `：${said}` : ''}。`, detail());
    }
    forgetAccount();
    current.step = 'configure';
    const setup = await run(ghPath, ['auth', 'setup-git', '--hostname', host], timeouts.commandMs, signal);
    signal.throwIfAborted();
    if (setup.code !== 0) {
      const { reason, detail: said } = commandFailure('gh auth setup-git', setup, timeouts.commandMs);
      fail(`已登录 GitHub，但 git 推送配置失败：${reason}。可点「配置 git 推送」重试。`, said);
    }
  }

  function launch(kind: Job['kind'], body: (current: Job) => Promise<void>): Job {
    const current: Job = { id: randomUUID(), kind, state: 'running', step: kind === 'install' ? 'resolve' : 'start',
      started: performance.now(), abort: new AbortController() };
    job = current;
    current.done = body(current).then(() => { current.state = 'done'; }, (error: unknown) => {
      if (current.abort.signal.aborted) {
        current.state = 'cancelled';
        if (closing.signal.aborted) current.error = '主机正在关闭，已中止。';
        return;
      }
      current.state = 'failed';
      current.error = error instanceof StepFailure ? error.message : `出错：${cleanOutput(messageOf(error), home)}`;
      if (error instanceof StepFailure && error.detail) current.detail = error.detail;
      console.error(`[github] ${kind === 'install' ? '安装 gh' : '登录 GitHub'}失败：${current.error}${current.detail ? `\n${current.detail}` : ''}`);
    }).finally(() => {
      current.ended = performance.now();
      current.code = undefined;
      forgetAccount();
    });
    return current;
  }

  /** A short gh command (logout, setup-git) under the same one-at-a-time rule. */
  async function single<T>(work: () => Promise<T>): Promise<T> {
    if (job?.state === 'running') throw new HttpError(409, job.kind === 'install' ? '正在安装 gh，请稍后再试。' : 'GitHub 登录正在进行，请先完成或取消。');
    if (quick) throw new HttpError(409, '另一个 GitHub 操作正在进行，请稍后再试。');
    const pending = work();
    quick = pending;
    try { return await pending; }
    finally { quick = undefined; }
  }

  async function signedIn(): Promise<{ login: string }> {
    const gh = await ghState();
    if (gh.state !== 'ready') throw new HttpError(409, gh.state === 'missing' ? 'gh 尚未安装。' : 'gh 不可用，请先安装或更新 gh。');
    const known = await accountFor(true);
    if (known.state === 'signed-out' || !('login' in known) || !known.login) throw new HttpError(409, '还没有登录 GitHub。');
    return { login: known.login };
  }

  async function act(input: Record<string, unknown>, verify: () => void) {
    const { action } = input;
    const keys = Object.keys(input);
    if (action === 'logout' ? keys.some(key => key !== 'action' && key !== 'revoke') || (input.revoke !== undefined && input.revoke !== false)
      : keys.length !== 1) {
      throw new HttpError(400, 'Unexpected GitHub fields.');
    }
    if (closing.signal.aborted) throw new HttpError(503, '主机正在关闭，请稍后再试。');
    if (action === 'install' || action === 'login') {
      const refused = issue();
      if (refused) throw new HttpError(409, refused);
      if (job?.state === 'running') {
        if (job.kind === action) return status();
        throw new HttpError(409, job.kind === 'install' ? '正在安装 gh，装好后再登录。' : 'GitHub 登录正在进行，请先完成或取消。');
      }
      if (quick) throw new HttpError(409, '另一个 GitHub 操作正在进行，请稍后再试。');
      const gh = await ghState();
      verify();
      // Another request may have started one while gh answered.
      if (busy()) throw new HttpError(409, '另一个 GitHub 操作正在进行，请稍后再试。');
      if (action === 'install') {
        if (gh.state !== 'ready') launch('install', install);
        return status();
      }
      const current = launch('login', login);
      // gh prints the code within a second or two; an install first takes longer, and the page polls for it.
      const deadline = performance.now() + timeouts.codeWaitMs;
      while (gh.state === 'ready' && current.state === 'running' && current.step === 'start' && performance.now() < deadline) await delay(50);
      return status();
    }
    if (action === 'cancel') {
      const current = job;
      if (current?.state !== 'running') throw new HttpError(409, '没有进行中的安装或登录。');
      current.abort.abort();
      await current.done;
      return status();
    }
    if (action === 'logout') {
      await single(async () => {
        const { login: user } = await signedIn();
        verify();
        const args = ['auth', 'logout', '--hostname', host, '--user', user, ...(input.revoke === false ? ['--no-revoke'] : [])];
        const ran = await run(ghPath, args, timeouts.commandMs);
        forgetAccount();
        if (ran.code !== 0) {
          const { reason, detail } = commandFailure(`gh ${args.join(' ')}`, ran, timeouts.commandMs);
          // gh 2.106+ revokes the token first and keeps the local login when that fails, naming --no-revoke; its first
          // line is the cause (its last one is the hint).
          const keptLocal = input.revoke !== false && /--no-revoke/.test(`${ran.stdout}${ran.stderr}`);
          const cause = cleanOutput(`${ran.stdout}\n${ran.stderr}`, home).split('\n')[0]?.slice(0, 240).replace(/[.。]+$/, '');
          throw new HttpError(502, keptLocal ? `退出登录失败：GitHub 没能吊销这个令牌${cause ? `（${cause}）` : ''}，本机登录已保留。`
            : `退出登录失败：${reason}。`, { detail, ...(keptLocal && { localOnly: true }) });
        }
      });
      return status(true);
    }
    if (action === 'setup-git') {
      await single(async () => {
        await signedIn();
        verify();
        const ran = await run(ghPath, ['auth', 'setup-git', '--hostname', host], timeouts.commandMs);
        forgetAccount();
        if (ran.code !== 0) {
          const { reason, detail } = commandFailure('gh auth setup-git', ran, timeouts.commandMs);
          throw new HttpError(502, `git 推送配置失败：${reason}。`, { detail });
        }
      });
      return status(true);
    }
    throw new HttpError(400, 'Unknown GitHub action.');
  }

  /** GET (`?fresh=1` asks GitHub again) and POST `{action}` of /api/settings/github. */
  const handle: RouteHandler = async (req, res, url, { verify }) => {
    if (url.pathname !== route) return false;
    if (req.method === 'GET') {
      const fresh = url.searchParams.get('fresh');
      if ([...url.searchParams.keys()].some(key => key !== 'fresh') || (fresh !== null && fresh !== '1')) {
        throw new HttpError(400, 'GitHub status accepts only fresh=1.');
      }
      const body = await status(fresh === '1');
      verify();
      json(res, 200, body);
      return true;
    }
    if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
    if (url.search) throw new HttpError(400, 'GitHub actions do not accept query parameters.');
    const input = await readJson(req, 1024);
    verify();
    json(res, 200, await act(input, verify));
    return true;
  };

  function busy(): boolean {
    return job?.state === 'running' || quick !== undefined;
  }

  async function close(): Promise<void> {
    closing.abort();
    job?.abort.abort();
    await Promise.allSettled([job?.done, quick]);
  }

  return { handle, status, act, close, get busy() { return busy(); } };
}
