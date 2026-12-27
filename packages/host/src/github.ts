import { object as record, type Principal } from '@polyforge/contract';
import { PfError, GoRawJSON } from '@polyforge/kernel';
import { randomUUID } from 'node:crypto';
import { readdirSync, rmSync, statSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { compareVersions } from '@polyforge/contract';
import { conflictingWorkspace } from '@polyforge/workspace';
import {
  download, fetchBytes, networkReason, passEnv, proxyKeys, reapRecorded, redactedTail, releaseTarget, runLong, seconds,
  urlCredentials,
} from './tool-install.ts';
import { messageOf, runFile, StepFailure, type Ran } from '@polyforge/kernel';
import type { Long, Origin } from './tool-install.ts';

// Settings → 主机 → Git 与 GitHub (sections account and gh): the host's gh and its github.com login. gh is installed on demand as the one file
// ~/.local/bin/gh (on the image's PATH, so the browser terminal, the pf daemon and the work-item steps find the same
// gh) from the official cli/cli release archive, checked against that release's checksums file. The login is GitHub's
// device flow, `gh auth login --web`: gh prints a one-time code and https://github.com/login/device, the page shows
// both, and gh polls GitHub until the owner authorized it. Then `gh auth setup-git` makes git's HTTPS credentials come
// from gh. gh keeps the token where gh's own lookup puts it (GH_CONFIG_DIR, else $XDG_CONFIG_HOME/gh, else
// ~/.config/gh) — the service passes those variables on as they are, so every gh of the host (terminal, daemon, steps,
// git's credential helper) shares one login; all of them lie on the data volume. Steps may use this login; the AIHub
// credentials stay theirs to never see.
// One install or login runs at a time per host. A login's gh runs in its own process group and is killed on cancel,
// after 16 minutes (GitHub's device codes live 15) and when the station closes; its pid and start time sit in
// <state>/github-login.json, so a station that died without closing kills the leftover gh at its next start.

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
const origin: Origin = { host: 'github.com', name: 'GitHub', size: bytes => `${bytes / 1024} KiB`, stallHint: true };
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

function fail(message: string, detail?: string): never {
  throw new StepFailure('github', message, detail);
}

/**
 * gh's output for a failure's detail: ANSI escapes gone, HOME shortened, anything token-like masked (GitHub's token
 * prefixes, a URL's credentials, a long value after Bearer, Basic or token — gh's own 「OAuth token: HTTP 404」 stays),
 * its last 40 lines.
 */
function cleanOutput(text: string, home: string): string {
  return redactedTail(text, ghMasks, [[home, '~']]);
}
const ghMasks = [
  [/\b(gh[opsur]_)[A-Za-z0-9_]{8,}/g, '$1***'], [/\bgithub_pat_[A-Za-z0-9_]{8,}/g, 'github_pat_***'], urlCredentials,
  [/(\bBearer|\bBasic|token)([\s:=]+)[A-Za-z0-9._~+/=-]{20,}/gi, '$1$2***'],
] as const;
/** The last line gh wrote, for a one-line reason. */
const lastLine = (text: string, home: string) => cleanOutput(text, home).split('\n').at(-1)?.slice(0, 240).replace(/[.。]+$/, '') ?? '';

export type GitHubOptions = {
  /** The station's state directory: <state>/github-login.json records a running login's gh. */
  state: string;
  /** The workstation root: ~/.local must lie outside it (session tools write there). */
  workspace: string;
  /** The registered workspaces the native host bounds ~/.local by; unset: the workstation root alone. */
  registeredWorkspaces?: () => readonly string[];
  home?: string;
  /** The environment gh's lookup and proxy variables come from. */
  env?: NodeJS.ProcessEnv;
  request?: typeof fetch;
  timeouts?: Partial<GitHubTimeouts>;
  platform?: NodeJS.Platform;
  arch?: string;
  /** Test only: a stand-in for the Mac's tar, which reads zip archives. */
  tar?: string;
};

/** The environment every gh of this host runs in — the page's login and `pf feedback issue --submit` — so they share one login. */
export function ghEnv(home: string, base: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const noBrowser = platform === 'darwin' ? '/usr/bin/false' : '/bin/false';
  return passEnv({
    HOME: home, PATH: `${join(home, '.local', 'bin')}:/usr/local/bin:/usr/bin:/bin`, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TERM: 'dumb',
    NO_COLOR: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_NO_EXTENSION_UPDATE_NOTIFIER: '1', GH_PROMPT_DISABLED: '1',
    GH_SPINNER_DISABLED: '1', BROWSER: noBrowser, GH_BROWSER: noBrowser,
  }, base, ['GH_CONFIG_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'TMPDIR', ...proxyKeys]);
}

export function createGitHub({ state, workspace, registeredWorkspaces, home = homedir(), env: baseEnv = process.env, request = fetch,
  timeouts: overrides = {}, platform = process.platform, arch: nodeArch = process.arch,
  tar = '/usr/bin/tar' }: GitHubOptions) {
  const timeouts = { ...defaultTimeouts, ...overrides };
  const prefix = join(home, '.local');
  const ghPath = join(prefix, 'bin', 'gh');
  const pidFile = join(state, pidFileName);
  const target = releaseTarget(platform, nodeArch);
  const mac = platform === 'darwin';
  const env = ghEnv(home, baseEnv, platform);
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
    if (!target) return `此主机平台（${platform}/${nodeArch}）没有可安装的 gh。`;
    if (!isAbsolute(home)) return 'gh 的安装目录 ~/.local 必须在工作空间之外。';
    const conflict = conflictingWorkspace(prefix, registeredWorkspaces ? registeredWorkspaces() : [workspace]);
    if (conflict) return `gh 的安装目录 ~/.local 必须在工作空间 ${conflict} 之外。`;
  }

  // A station that died without closing left these behind: the login's gh and an install's scratch directory.
  function reapLeftovers(): void {
    const pid = reapRecorded(pidFile);
    if (pid) console.warn(`[github] 结束了上次主机进程留下的 gh auth login（pid ${pid}）。`);
    try {
      for (const name of readdirSync(prefix)) {
        if (name.startsWith(scratchPrefix)) rmSync(join(prefix, name), { recursive: true, force: true });
      }
    } catch { /* no ~/.local yet */ }
  }
  reapLeftovers();

  function run(file: string, args: string[], timeoutMs: number, signal?: AbortSignal): Promise<Ran> {
    return runFile(file, args, { env, timeoutMs, signal: signal ? AbortSignal.any([signal, closing.signal]) : closing.signal });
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

  /** The newest gh release: github.com/cli/cli/releases/latest redirects to its tag (no API rate limit). */
  async function latestVersion(signal: AbortSignal): Promise<string> {
    const url = `${releases}/latest`;
    let response: Response;
    try {
      response = await request(url, { redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(timeouts.resolveMs)]) });
    } catch (error) {
      if (signal.aborted) throw error;
      fail(networkReason('查询 gh 的最新版本', error, timeouts.resolveMs, origin.host), `地址：${url}\n错误：${messageOf(error)}`);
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

  /** Installs the newest gh release as ~/.local/bin/gh: download, checksum, extract, version check, then one rename. */
  async function install(current: Job): Promise<void> {
    const { signal } = current.abort;
    current.step = 'resolve';
    const version = await latestVersion(signal);
    current.version = version;
    const asset = `gh_${version}_${target}.${mac ? 'zip' : 'tar.gz'}`;
    const base = `${releases}/download/v${version}`;
    current.step = 'download';
    current.received = 0;
    const sums = (await fetchBytes(request, `${base}/gh_${version}_checksums.txt`, origin, '下载 gh 的校验和文件', maxChecksumsBytes,
      timeouts.checksumsMs, signal)).toString('utf8');
    const expected = sums.split('\n').map(line => /^([0-9a-f]{64})\s+\*?(\S+)\s*$/.exec(line.trim()))
      .find(match => match?.[2] === asset)?.[1];
    if (!expected) fail(`gh ${version} 的校验和文件里没有 ${asset}，已拒绝安装。`, `地址：${base}/gh_${version}_checksums.txt`);
    await mkdir(join(prefix, 'bin'), { recursive: true, mode: 0o755 })
      .catch(error => fail(`无法创建 ~/.local/bin：${cleanOutput(messageOf(error), home)}`));
    // Next to ~/.local/bin, so the checked binary moves into place with one rename on the same file system.
    const scratch = await mkdtemp(join(prefix, scratchPrefix)).catch(error => fail(`无法创建临时目录：${cleanOutput(messageOf(error), home)}`));
    try {
      const tarball = join(scratch, asset);
      const { digests } = await download(request, `${base}/${asset}`, tarball, { origin, name: 'gh', limit: maxTarballBytes, signal,
        downloadMs: timeouts.downloadMs, stallMs: timeouts.stallMs, hashes: ['sha256'], progress: (received, total) => {
          current.received = received;
          if (total) current.total = total;
        } });
      const actual = digests.sha256.toString('hex');
      current.step = 'verify';
      if (actual !== expected) {
        fail(`${asset} 与 GitHub 官方校验和不一致，已拒绝安装。`, `地址：${base}/${asset}\n期望 sha256：${expected}\n实际 sha256：${actual}`);
      }
      current.step = 'extract';
      const member = `gh_${version}_${target}/bin/gh`;
      const [command, flags] = mac ? [tar, '-xf'] : ['tar', '-xzf'];
      const extracted = await run(command, [flags, tarball, '-C', scratch, '--no-same-owner', member], timeouts.extractMs, signal);
      signal.throwIfAborted();
      if (extracted.code !== 0) {
        const { reason, detail } = commandFailure(`tar ${flags} ${asset}`, extracted, timeouts.extractMs);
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
    let end: Long;
    try {
      end = await runLong(ghPath, args, { env, signal, timeoutMs: timeouts.loginMs, maxOutput: maxOutputBytes, pidFile,
        pidFileError: '[github] 无法记录 gh 登录进程', onOutput: (_stdout, output) => {
          if (current.code) return;
          const text = stripVTControlCharacters(output);
          const code = /one-time code: ([A-Z0-9]{4}-[A-Z0-9]{4})\b/.exec(text)?.[1];
          // Only GitHub's own device page is ever shown; gh names no other URL in this flow.
          if (code && text.includes(deviceUrl)) {
            current.code = code;
            current.codeAt = performance.now();
            current.step = 'authorize';
          }
        } });
    } finally { current.code = undefined; }
    signal.throwIfAborted();
    const { output, timedOut, overflow } = end;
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
    if (job?.state === 'running') throw new PfError('HTTP-409', job.kind === 'install' ? '正在安装 gh，请稍后再试。' : 'GitHub 登录正在进行，请先完成或取消。');
    if (quick) throw new PfError('HTTP-409', '另一个 GitHub 操作正在进行，请稍后再试。');
    const pending = work();
    quick = pending;
    try { return await pending; }
    finally { quick = undefined; }
  }

  async function signedIn(): Promise<{ login: string }> {
    const gh = await ghState();
    if (gh.state !== 'ready') throw new PfError('HTTP-409', gh.state === 'missing' ? 'gh 尚未安装。' : 'gh 不可用，请先安装或更新 gh。');
    const known = await accountFor(true);
    if (known.state === 'signed-out' || !('login' in known) || !known.login) throw new PfError('HTTP-409', '还没有登录 GitHub。');
    return { login: known.login };
  }

  async function act(input: Record<string, unknown>, verify: () => void) {
    const { action } = input;
    const keys = Object.keys(input);
    if (action === 'logout' ? keys.some(key => key !== 'action' && key !== 'revoke') || (input.revoke !== undefined && input.revoke !== false)
      : keys.length !== 1) {
      throw new PfError('HTTP-400', 'Unexpected GitHub fields.');
    }
    if (closing.signal.aborted) throw new PfError('HTTP-503', '主机正在关闭，请稍后再试。');
    if (action === 'install' || action === 'login') {
      const refused = issue();
      if (refused) throw new PfError('HTTP-409', refused);
      if (job?.state === 'running') {
        if (job.kind === action) return status();
        throw new PfError('HTTP-409', job.kind === 'install' ? '正在安装 gh，装好后再登录。' : 'GitHub 登录正在进行，请先完成或取消。');
      }
      if (quick) throw new PfError('HTTP-409', '另一个 GitHub 操作正在进行，请稍后再试。');
      const gh = await ghState();
      verify();
      // Another request may have started one while gh answered.
      if (busy()) throw new PfError('HTTP-409', '另一个 GitHub 操作正在进行，请稍后再试。');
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
      if (current?.state !== 'running') throw new PfError('HTTP-409', '没有进行中的安装或登录。');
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
          throw new PfError('HTTP-502', keptLocal ? `退出登录失败：GitHub 没能吊销这个令牌${cause ? `（${cause}）` : ''}，此主机上的登录已保留。`
            : `退出登录失败：${reason}。`, new GoRawJSON(JSON.stringify({ detail, ...(keptLocal && { localOnly: true }) })));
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
          throw new PfError('HTTP-502', `git 推送配置失败：${reason}。`, new GoRawJSON(JSON.stringify({ detail })));
        }
      });
      return status(true);
    }
    throw new PfError('HTTP-400', 'Unknown GitHub action.');
  }

  async function read(_principal: Principal, { verify, fresh }: { verify(): void; fresh: boolean }, _signal: AbortSignal) {
    const answer = await status(fresh);
    verify();
    return answer;
  }

  function change(_principal: Principal, { body, verify }: { body: Record<string, unknown>; verify(): void }, _signal: AbortSignal) {
    return act(body, verify);
  }

  function busy(): boolean {
    return job?.state === 'running' || quick !== undefined;
  }

  /**
   * 系统软件包's default list names gh: installs it as 安装 gh does when ~/.local/bin/gh is not a working one (an install
   * already running is waited for) and answers whether it is ready now, with the install's reason when not.
   */
  async function ensureGh(): Promise<{ ready: boolean; error?: string }> {
    if ((await ghState()).state === 'ready') return { ready: true };
    const refused = issue();
    if (refused) return { ready: false, error: refused };
    if (quick) await quick.catch(() => {});
    // A page's install may have started meanwhile: that one is waited for.
    if (!busy()) launch('install', install);
    const current = job!;
    await current.done;
    if ((await ghState()).state === 'ready') return { ready: true };
    return { ready: false, error: current.kind === 'install' && current.error ? current.error : 'gh 没有装好。' };
  }

  async function close(): Promise<void> {
    closing.abort();
    job?.abort.abort();
    await Promise.allSettled([job?.done, quick]);
  }

  return { read, change, close, ensureGh, get busy() { return busy(); } };
}
