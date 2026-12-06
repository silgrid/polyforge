import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { HttpError, json, readJson, record } from './http.ts';
import type { Data } from './http.ts';
import type { RouteHandler } from './workspace-index.ts';
import { errorText } from '@polyforge/pf-core/errors';

// 设置 → 常规 → 开发环境 (plan-distribution v2 §7.2): the host's language toolchains through mise, which base image B
// ships at /usr/local/bin/mise (V/workstation/kiri/base/README.md). Each install runs `mise use --global --pin
// <tool>@<version>` as the station user, so the version lands in mise's data directory on the state volume and the
// global config `$MISE_CONFIG_DIR/config.toml` (B: ~/.config/mise/config.toml) names it; terminals and agents reach it
// through mise's shims. The private Node at /opt/polyforge/node is never touched: mise installs its own Node.
// One operation runs per host at a time, with a fixed environment (no service secrets, no pf XDG_CONFIG_HOME); its
// output streams to every open page as `{type:'host-env'}` frames (event-stream.ts broadcast) and stays readable through
// GET /api/host/env. 「国内镜像」 points Node at npmmirror, Go at USTC (whose .sha256 files redirect to dl.google.com, so
// mise's own checksum check runs), Rust at rsproxy.cn; Python's precompiled builds have no mise mirror setting (mise
// fetches python-build-standalone from github.com only), so with the mirror on the service downloads the same tarball
// from npmmirror's python-build-standalone mirror, checks it against that release's SHA256SUMS, unpacks it into
// `$MISE_DATA_DIR/installs/python/<version>` (where mise adopts it as installed) and then runs `mise use`. Java has no
// mirror (Temurin from Adoptium). A host without mise (images before base B, dev.22–25) is read-only: 「需要更新主机镜像」.
// The Python, Go and Rust notes say what a missing C compiler costs only where /usr/bin/cc is absent: base level 4
// (dev.31) brings build-essential, earlier images have no compiler.
// 重建环境 (env-rebuild.ts, polyforge#319) reads a repository's root `.mise.toml` through `declared` (`mise ls --current
// --json` in that directory, the file left untrusted — no trusted path, MISE_YES=0 and an empty state directory of the
// read's own: mise reads plain tool versions from it but refuses a template, an [env] or a hook, which would run a
// command while the list is read) and installs each
// version it names through `installOnly`: `mise install <tool>@<version>` — the same job, mirrors and Python adoption as an
// install here, but the global config is left as it is (the repository's directory selects the version). Neither is a
// route of its own: both run only under /api/host/rebuild, which has this route's gates.

const route = '/api/host/env';
export const defaultMise = '/usr/local/bin/mise';
/** The C compiler base image B carries from level 4 (build-essential); the missing-compiler notes go with it. */
export const defaultCompiler = '/usr/bin/cc';
/** npmmirror's copy of github.com/astral-sh/python-build-standalone releases: `<tag>/<file>`, JSON listings. */
export const defaultPythonMirror = 'https://registry.npmmirror.com/-/binary/python-build-standalone/';
export const mirrors = {
  node: 'https://npmmirror.com/mirrors/node/',
  go: 'https://mirrors.ustc.edu.cn/golang',
  rustDist: 'https://rsproxy.cn',
  rustRoot: 'https://rsproxy.cn/rustup',
} as const;
const officialRustupRoot = 'https://static.rust-lang.org/rustup';
const settingsFile = 'host-env.json';
const scratchPrefix = '.pf-env-';
const maxLogLines = 2000;
const maxLineChars = 500;
const keepFinishedMs = 30 * 60_000;
const toolsTtlMs = 5_000;
const maxListingBytes = 2 * 1024 * 1024;
const maxSumsBytes = 1024 * 1024;
const maxTarballBytes = 300 * 1024 * 1024;

export type HostEnvTimeouts = { installMs: number; stallMs: number; commandMs: number; listingMs: number; downloadMs: number };
const defaultTimeouts: HostEnvTimeouts = {
  installMs: 60 * 60_000, stallMs: 10 * 60_000, commandMs: 60_000, listingMs: 60_000, downloadMs: 30 * 60_000,
};

export type ToolId = 'node' | 'python' | 'go' | 'java' | 'rust';
type Choice = { version: string; label: string; recommended?: true };
/** `noCompiler`: a sentence added to `note` only on a host without a C compiler (images before base level 4). */
type Tool = { id: ToolId; label: string; choices: Choice[]; note?: string; noCompiler?: string; mirror: string };
/**
 * The languages Settings offers and their recommended versions (2026-12): the newest LTS or stable first, then a few
 * recent ones. A major or minor prefix lets mise pick its newest release, and `--pin` writes that exact release.
 * Update this table with the language's releases.
 */
export const hostEnvTools: readonly Tool[] = [
  { id: 'node', label: 'Node.js', mirror: 'npmmirror.com', choices: [
    { version: '26', label: '26（LTS）', recommended: true }, { version: '24', label: '24（LTS）' }, { version: '22', label: '22（维护期）' }] },
  { id: 'python', label: 'Python', mirror: 'npmmirror.com（python-build-standalone）', choices: [
    { version: '3.15', label: '3.15', recommended: true }, { version: '3.14', label: '3.14' }, { version: '3.13', label: '3.13' },
    { version: '3.12', label: '3.12' }],
  note: '预编译版本（python-build-standalone）。', noCompiler: '主机镜像没有 C 编译器，需要编译的 pip 包装不上。' },
  { id: 'go', label: 'Go', mirror: 'mirrors.ustc.edu.cn', choices: [
    { version: '1.27', label: '1.27', recommended: true }, { version: '1.26', label: '1.26' }],
  noCompiler: '主机镜像没有 C 编译器，cgo 不可用（Go 会自动关闭 cgo）。' },
  { id: 'java', label: 'Java', mirror: '', choices: [
    { version: 'temurin-25', label: '25（LTS，Temurin）', recommended: true }, { version: 'temurin-21', label: '21（LTS，Temurin）' },
    { version: 'temurin-17', label: '17（LTS，Temurin）' }, { version: 'temurin-27', label: '27（Temurin）' }],
  note: '没有国内镜像，从 Adoptium（GitHub）下载。' },
  { id: 'rust', label: 'Rust', mirror: 'rsproxy.cn', choices: [
    { version: 'stable', label: 'stable', recommended: true }, { version: '1.99', label: '1.99' }, { version: '1.98', label: '1.98' }],
  note: '用 rustup 的 minimal 配置安装（rustc、cargo、rust-std）。', noCompiler: '主机镜像没有链接器（cc），多数 crate 无法构建。' },
];
const toolIds = new Set<string>(hostEnvTools.map(tool => tool.id));
const toolOf = (id: ToolId) => hostEnvTools.find(tool => tool.id === id)!;
/** A version a request may name: digits, letters, `.`, `+`, `-`, `_`; never mise's `ref:`/`path:`/`prefix:` forms or `system`. */
export function validToolVersion(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/.test(value) && value !== 'system' && !value.includes('..');
}

export type MirrorChoice = 'china' | 'official';
/**
 * 下载源 as <state>/host-env.json keeps it (国内镜像 when none or unreadable): mise's mirrors here, and the Ubuntu sources
 * of 系统软件包 (system-packages.ts), one switch for both.
 */
export function readMirrorChoice(state: string): MirrorChoice {
  try {
    const saved = record(JSON.parse(readFileSync(join(state, settingsFile), 'utf8')))?.mirror;
    return saved === 'official' ? 'official' : 'china';
  } catch { return 'china'; }
}
type Action = 'install' | 'remove' | 'default';
type JobState = 'running' | 'done' | 'failed' | 'cancelled';
type Job = {
  /** `tool`: an offered tool, or (重建环境's installOnly) any tool a repository's .mise.toml names. `only`: install, no global. */
  id: string; action: Action; tool: string; version: string; state: JobState; mirror: MirrorChoice; only?: true;
  started: number; ended?: number; error?: string; detail?: string;
  log: string[]; total: number; abort: AbortController; done?: Promise<void>;
};
/** A version a repository's .mise.toml names: as written (`requested`), as mise resolves it, and whether it is installed. */
export type DeclaredTool = { tool: string; requested: string; version: string; installed: boolean };
export type InstalledVersion = { version: string; active: boolean; requested?: string };
export type ToolStatus = {
  id: ToolId; label: string; choices: Choice[]; note?: string; mirror?: string;
  installed: InstalledVersion[]; configured?: string;
};
export type HostEnvJob = {
  id: string; action: Action; tool: string; version: string; state: JobState; mirror: MirrorChoice; elapsedMs: number;
  error?: string; detail?: string;
};
export type HostEnvStatus = {
  available: boolean; issue?: string; mise?: string; mirror: MirrorChoice; config: string; shims: string;
  tools: ToolStatus[]; toolsError?: string; job?: HostEnvJob & { log: string[]; from: number };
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
const messageOf = (error: unknown) => errorText(error).split('\n')[0].slice(0, 300);
const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const seconds = (ms: number) => ms >= 60_000 && ms % 60_000 === 0 ? `${ms / 60_000} 分钟` : `${Math.round(ms / 1000)} 秒`;

/** One line of mise's output for the log: ANSI gone, HOME shortened, credentials masked, at most maxLineChars. */
export function cleanLine(line: string, home: string): string {
  let out = stripVTControlCharacters(line).replace(/\r/g, '').trimEnd();
  if (home.length > 1) out = out.replaceAll(home, '~');
  out = out.replace(/(\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1***@')
    .replace(/\b(gh[opsur]_)[A-Za-z0-9_]{8,}/g, '$1***').replace(/\bgithub_pat_[A-Za-z0-9_]{8,}/g, 'github_pat_***')
    .replace(/(\bBearer|\bBasic|token)([\s:=]+)[A-Za-z0-9._~+/=-]{20,}/gi, '$1$2***');
  return out.length > maxLineChars ? `${out.slice(0, maxLineChars)}…` : out;
}

/** python-build-standalone's target triple for this machine. */
function pythonTriple(arch: string): string | undefined {
  return arch === 'x64' ? 'x86_64-unknown-linux-gnu' : arch === 'arm64' ? 'aarch64-unknown-linux-gnu' : undefined;
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try { process.kill(-child.pid, signal); }
  catch {
    try { child.kill(signal); } catch { /* already gone */ }
  }
}

function executable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch { return false; }
}

export type HostEnvOptions = {
  /** The station's state directory: <state>/host-env.json keeps the mirror choice. */
  state: string;
  /** An outdated Mac app or image (station-preflight.ts): nothing is installed. */
  stationIssue?: string;
  home?: string;
  /** Where mise's directory variables, TMPDIR, the proxy and the CA variables come from. */
  env?: NodeJS.ProcessEnv;
  mise?: string;
  /** The C compiler whose absence the Python, Go and Rust notes mention (defaultCompiler). */
  compiler?: string;
  /** A host-wide frame to every open page (event-stream.ts broadcast). */
  broadcast?: (frame: Data) => void;
  request?: typeof fetch;
  pythonMirror?: string;
  timeouts?: Partial<HostEnvTimeouts>;
  platform?: NodeJS.Platform;
  arch?: string;
};

export function createHostEnv({ state, stationIssue, home = homedir(), env: baseEnv = process.env, mise = defaultMise,
  compiler = defaultCompiler, broadcast = () => {}, request = fetch, pythonMirror = defaultPythonMirror, timeouts: overrides = {},
  platform = process.platform, arch = process.arch }: HostEnvOptions) {
  const timeouts = { ...defaultTimeouts, ...overrides };
  const dirs = {
    config: baseEnv.MISE_CONFIG_DIR || join(home, '.config', 'mise'),
    data: baseEnv.MISE_DATA_DIR || join(home, '.local', 'share', 'mise'),
    cache: baseEnv.MISE_CACHE_DIR || join(home, '.cache', 'mise'),
    state: baseEnv.MISE_STATE_DIR || join(home, '.local', 'state', 'mise'),
  };
  const globalConfig = join(dirs.config, 'config.toml');
  const shown = (path: string) => path === home ? '~' : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
  const closing = new AbortController();
  let mirror = readMirrorChoice(state);
  let job: Job | undefined;
  let tools: { at: number; value: ToolStatus[]; error?: string } | undefined;
  let reading: Promise<void> | undefined;
  let miseVersion: { key: string; value?: string } | undefined;
  let pendingLines: string[] = [];
  let pendingFrom = 0;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;

  async function saveMirror(choice: MirrorChoice) {
    const path = join(state, settingsFile);
    const pending = `${path}.${process.pid}-${Date.now()}`;
    try {
      await writeFile(pending, `${JSON.stringify({ mirror: choice })}\n`, { mode: 0o600, flag: 'wx' });
      await rename(pending, path);
    } finally { await rm(pending, { force: true }); }
  }

  /** A scratch directory a station that died mid-install left in mise's data directory. */
  function reapLeftovers() {
    try {
      for (const name of readdirSync(dirs.data)) if (name.startsWith(scratchPrefix)) rmSync(join(dirs.data, name), { recursive: true, force: true });
    } catch { /* no data directory yet */ }
  }
  reapLeftovers();

  /** Why this host installs nothing, if it does not. */
  function issue(): string | undefined {
    if (stationIssue) return stationIssue;
    if (platform !== 'linux') return `此主机平台（${platform}）不支持开发环境管理。`;
    if (!executable(mise)) return '需要更新主机镜像：当前主机镜像没有内置 mise，这里只能查看。Mac 请更新 Polyforge 应用，Linux 主机请重新运行安装命令。';
  }

  /** The environment every mise command runs with: fixed, nothing of the service's own beyond the listed variables. */
  function miseEnv(choice: MirrorChoice): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      HOME: home, PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TERM: 'dumb', NO_COLOR: '1',
      MISE_YES: '1', MISE_DISABLE_UPDATE_WARNING: '1', MISE_CONFIG_DIR: dirs.config, MISE_DATA_DIR: dirs.data,
      MISE_CACHE_DIR: dirs.cache, MISE_STATE_DIR: dirs.state,
      // mise is the musl build, so rustup would otherwise pick the musl host toolchain (and fail its own check).
      ...(pythonTriple(arch) && { MISE_RUST_DEFAULT_HOST: pythonTriple(arch) }),
      // A rustup root makes mise download the rustup-init binary; without one it fetches sh.rustup.rs, which needs curl.
      RUSTUP_UPDATE_ROOT: choice === 'china' ? mirrors.rustRoot : officialRustupRoot,
      ...(choice === 'china' && { MISE_NODE_MIRROR_URL: mirrors.node, MISE_GO_DOWNLOAD_MIRROR: mirrors.go,
        RUSTUP_DIST_SERVER: mirrors.rustDist }),
    };
    for (const key of ['TMPDIR', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy', 'ALL_PROXY',
      'all_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR']) {
      const value = baseEnv[key];
      if (value) env[key] = value;
    }
    return env;
  }

  /** A short mise command (ls, --version): its output, or why it failed. */
  function quick(args: string[], cwd = '/', extra: NodeJS.ProcessEnv = {}):
    Promise<{ code: number | null; stdout: string; stderr: string; error?: string }> {
    return new Promise(resolve => {
      execFile(mise, args, { env: { ...miseEnv(mirror), ...extra }, cwd, timeout: timeouts.commandMs, killSignal: 'SIGKILL',
        maxBuffer: 4 * 1024 * 1024, signal: closing.signal }, (error, stdout, stderr) => {
        const failed = error as (NodeJS.ErrnoException & { code?: number | string | null }) | null;
        resolve({ code: failed ? (typeof failed.code === 'number' ? failed.code : null) : 0, stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''), ...(failed ? { error: messageOf(failed) } : {}) });
      });
    });
  }

  async function version(): Promise<string | undefined> {
    let key: string;
    try {
      const info = statSync(mise);
      key = `${info.ino}:${info.mtimeMs}:${info.size}`;
    } catch { return; }
    if (miseVersion?.key === key) return miseVersion.value;
    const ran = await quick(['--version']);
    const value = /^(\d{4}\.\d{1,2}\.\d{1,3})\b/.exec(ran.stdout.trim())?.[1];
    miseVersion = { key, value };
    return value;
  }

  /** `mise ls --json` from `/`, so only the global config counts: each offered tool's installs and global request. */
  async function readTools(): Promise<void> {
    const ran = await quick(['ls', '--json']);
    let parsed: Data | undefined;
    try { parsed = ran.code === 0 ? record(JSON.parse(ran.stdout || '{}')) : undefined; } catch { parsed = undefined; }
    if (!parsed) {
      const said = cleanLine(`${ran.stderr}`.trim().split('\n').at(-1) ?? '', home);
      tools = { at: performance.now(), value: tools?.value ?? hostEnvTools.map(tool => blankTool(tool)),
        error: `无法读取已安装的版本（mise ls${ran.code !== null ? ` 退出码 ${ran.code}` : ''}${said ? `：${said}` : ran.error ? `：${ran.error}` : ''}）。` };
      return;
    }
    tools = { at: performance.now(), value: hostEnvTools.map(tool => {
      const entries = Array.isArray(parsed[tool.id]) ? parsed[tool.id] as unknown[] : [];
      const installed: InstalledVersion[] = [];
      let configured: string | undefined;
      for (const entry of entries.map(record)) {
        if (!entry || typeof entry.version !== 'string' || !validToolVersion(entry.version)) continue;
        const global = record(entry.source)?.path === globalConfig;
        const requested = typeof entry.requested_version === 'string' ? entry.requested_version : undefined;
        if (global && requested) configured = requested;
        if (entry.installed === true) {
          installed.push({ version: entry.version, active: global && entry.active === true, ...(global && requested && { requested }) });
        }
      }
      return { ...blankTool(tool), installed, ...(configured && { configured }) };
    }) };
  }

  function blankTool(tool: Tool): ToolStatus {
    const note = `${tool.note ?? ''}${tool.noCompiler && !executable(compiler) ? tool.noCompiler : ''}`;
    return { id: tool.id, label: tool.label, choices: tool.choices, ...(note && { note }),
      ...(tool.mirror && { mirror: tool.mirror }), installed: [] };
  }

  async function refreshTools(): Promise<void> {
    reading ??= readTools().finally(() => { reading = undefined; });
    await reading;
  }

  function jobView(current: Job): HostEnvJob {
    return { id: current.id, action: current.action, tool: current.tool, version: current.version, state: current.state,
      mirror: current.mirror, elapsedMs: Math.round((current.ended ?? performance.now()) - current.started),
      ...(current.error && { error: current.error }), ...(current.detail && { detail: current.detail }) };
  }

  async function status(): Promise<HostEnvStatus> {
    const refused = issue();
    const recent = job && (job.state === 'running' || performance.now() - (job.ended ?? 0) < keepFinishedMs) ? job : undefined;
    const readable = platform === 'linux' && executable(mise);
    // While an operation runs the list stays as read before it (mise holds its own locks); it is read again after.
    if (readable && job?.state !== 'running' && (!tools || performance.now() - tools.at > toolsTtlMs)) await refreshTools();
    return {
      available: !refused, ...(refused && { issue: refused }), ...(readable && { mise: await version() }),
      mirror, config: shown(globalConfig), shims: shown(join(dirs.data, 'shims')),
      tools: readable && tools ? tools.value : hostEnvTools.map(tool => blankTool(tool)),
      ...(readable && tools?.error && { toolsError: tools.error }),
      ...(recent && { job: { ...jobView(recent), log: recent.log, from: recent.total - recent.log.length } }),
    };
  }

  function flush() {
    flushTimer = undefined;
    const current = job;
    if (!current) return;
    const lines = pendingLines;
    pendingLines = [];
    broadcast({ type: 'host-env', job: jobView(current), from: pendingFrom, lines });
    pendingFrom = current.total;
  }

  function scheduleFlush(now = false) {
    if (now) {
      if (flushTimer) clearTimeout(flushTimer);
      flush();
      return;
    }
    flushTimer ??= setTimeout(flush, 200);
  }

  function log(current: Job, text: string) {
    for (const raw of text.split('\n')) {
      const line = cleanLine(raw, home);
      if (!line.trim()) continue;
      current.log.push(line);
      current.total++;
      pendingLines.push(line);
      if (current.log.length > maxLogLines) current.log.shift();
      if (pendingLines.length > maxLogLines) {
        pendingLines.shift();
        pendingFrom++;
      }
    }
    scheduleFlush();
  }

  /** Runs mise with `args` for the job: its output goes to the log line by line; a non-zero exit fails the step. */
  function runMise(current: Job, args: string[], what: string): Promise<void> {
    log(current, `$ mise ${args.join(' ')}`);
    return new Promise((resolve, reject) => {
      const child = spawn(mise, args, { env: miseEnv(current.mirror), cwd: '/', stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      const tail: string[] = [];
      let partial = { out: '', err: '' };
      let lastOutput = performance.now();
      let reason: string | undefined;
      const take = (stream: 'out' | 'err', chunk: Buffer) => {
        lastOutput = performance.now();
        const text = partial[stream] + chunk.toString('utf8');
        const cut = text.lastIndexOf('\n');
        partial = { ...partial, [stream]: cut < 0 ? text : text.slice(cut + 1) };
        if (cut < 0) return;
        const lines = text.slice(0, cut);
        log(current, lines);
        tail.push(...lines.split('\n').map(line => cleanLine(line, home)).filter(line => line.trim()));
        if (tail.length > 60) tail.splice(0, tail.length - 60);
      };
      child.stdout.on('data', chunk => take('out', chunk));
      child.stderr.on('data', chunk => take('err', chunk));
      const stop = (why: string) => {
        if (reason) return;
        reason = why;
        signalGroup(child, 'SIGTERM');
        setTimeout(() => signalGroup(child, 'SIGKILL'), 3000).unref();
      };
      const onAbort = () => stop('aborted');
      const signal = AbortSignal.any([current.abort.signal, closing.signal]);
      signal.addEventListener('abort', onAbort, { once: true });
      const watchdog = setInterval(() => {
        if (performance.now() - lastOutput > timeouts.stallMs) stop('stalled');
        else if (performance.now() - current.started > timeouts.installMs) stop('timeout');
      }, Math.min(1000, timeouts.stallMs));
      child.once('error', error => {
        clearInterval(watchdog);
        signal.removeEventListener('abort', onAbort);
        reject(new StepFailure(`无法运行 mise：${messageOf(error)}`, `命令：mise ${args.join(' ')}`));
      });
      child.once('close', (code, killed) => {
        clearInterval(watchdog);
        signal.removeEventListener('abort', onAbort);
        for (const rest of [partial.out, partial.err]) if (rest.trim()) {
          log(current, rest);
          tail.push(cleanLine(rest, home));
        }
        if (code === 0 && !reason) return resolve();
        if (reason === 'aborted') return reject(new StepFailure('已取消。'));
        // mise's first ERROR line is the cause; the last two are its version and the --verbose hint.
        const said = (tail.find(line => /^mise ERROR /.test(line) && !/^mise ERROR (Version:|Run with --verbose)/.test(line)) ??
          [...tail].reverse().find(line => /error:|failed/i.test(line)))?.replace(/^mise\s+(ERROR\s+)?/, '').slice(0, 240);
        // Node 26's official build links libatomic, which an image without the libatomic1 package lacks.
        const library = /error while loading shared libraries: (lib[\w.+-]+\.so[\w.]*)/.exec(tail.join('\n'))?.[1];
        if (code !== null && !reason && library) {
          return reject(new StepFailure(`${what} 失败：主机镜像缺少 ${library}${library.startsWith('libatomic') ? '（Node 26 起需要）' : ''}，` +
            '请更新主机镜像，或换一个版本。', [`命令：mise ${args.join(' ')}`, `镜像：${current.mirror === 'china' ? '国内镜像' : '官方源'}`,
            '--- 输出末尾 ---', ...tail.slice(-40)].join('\n')));
        }
        const why = reason === 'stalled' ? `${what} 超过 ${seconds(timeouts.stallMs)}没有任何输出，已中止`
          : reason === 'timeout' ? `${what} 超过 ${seconds(timeouts.installMs)}没有完成，已中止`
          : code !== null ? `${what} 失败（mise 退出码 ${code}）${said ? `：${said}` : ''}`
          : `${what} 被信号 ${killed ?? '（未知）'} 结束`;
        reject(new StepFailure(`${why.replace(/[。.]+$/, '')}。`, [`命令：mise ${args.join(' ')}`,
          `镜像：${current.mirror === 'china' ? '国内镜像' : '官方源'}`, '--- 输出末尾 ---', ...tail.slice(-40)].join('\n')));
      });
    });
  }

  /** `tool@version` as mise reads it, with Rust's minimal rustup profile (rustc, cargo, rust-std; no 600 MB of docs). */
  const spec = (tool: string, version: string) => tool === 'rust' ? `rust[profile=minimal]@${version}` : `${tool}@${version}`;
  const display = (tool: string, version: string) =>
    `${toolIds.has(tool) ? toolOf(tool as ToolId).label : tool} ${version.replace(/^temurin-/, '')}`;

  async function fetchLimited(url: string, limit: number, timeoutMs: number, signal: AbortSignal): Promise<Buffer> {
    const response = await request(url, { redirect: 'follow', signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status}`);
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > limit) throw new Error(`超过 ${megabytes(limit)}`);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
  }

  /** The newest release of `prefix` (3.15 → the newest 3.15.x; 3.15.2 exactly) the Python mirror has for this machine. */
  async function pythonRelease(current: Job, prefix: string, triple: string) {
    const signal = AbortSignal.any([current.abort.signal, closing.signal]);
    const base = pythonMirror.endsWith('/') ? pythonMirror : `${pythonMirror}/`;
    const listing = async (url: string) => {
      try {
        const value = JSON.parse((await fetchLimited(url, maxListingBytes, timeouts.listingMs, signal)).toString('utf8'));
        if (!Array.isArray(value)) throw new Error('不是目录列表');
        return value.map(record).filter(entry => typeof entry?.name === 'string') as Data[];
      } catch (error) {
        if (signal.aborted) throw error;
        return fail(`无法读取 Python 镜像的目录（${new URL(url).host}）：${messageOf(error)}。请检查主机网络，或关闭「国内镜像」后重试。`,
          `地址：${url}\n错误：${messageOf(error)}`);
      }
    };
    log(current, `读取 Python 镜像目录 ${base}`);
    const tags = (await listing(base)).map(entry => String(entry.name).replace(/\/$/, '')).filter(name => /^\d{8}$/.test(name))
      .sort().reverse().slice(0, 6);
    const pattern = new RegExp(`^cpython-(\\d+\\.\\d+\\.\\d+)\\+(\\d{8})-${triple.replaceAll('.', '\\.')}-install_only_stripped\\.tar\\.gz$`);
    const exact = /^\d+\.\d+\.\d+$/.test(prefix);
    for (const tag of tags) {
      // A release the mirror cannot list (still syncing, gone) is skipped.
      const files = await listing(`${base}${tag}/`).catch((error: unknown) => {
        if (signal.aborted) throw error;
        return [] as Data[];
      });
      const names = new Set(files.map(entry => String(entry.name)));
      if (!names.has('SHA256SUMS')) continue;
      const matches = [...names].map(name => pattern.exec(name)).filter(match => match && match[2] === tag &&
        (exact ? match[1] === prefix : match[1].startsWith(`${prefix}.`))) as RegExpExecArray[];
      if (!matches.length) continue;
      const best = matches.sort((a, b) => {
        const left = a[1].split('.').map(Number);
        const right = b[1].split('.').map(Number);
        return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
      }).at(-1)!;
      return { version: best[1], tag, file: best[0], url: `${base}${tag}/${best[0]}`, sums: `${base}${tag}/SHA256SUMS` };
    }
    return fail(`Python 镜像最近的 ${tags.length} 个发布里没有 Python ${prefix}（${triple}）。可换一个版本，或关闭「国内镜像」后重试。`,
      `镜像：${base}\n查看的发布：${tags.join(', ') || '（无）'}`);
  }

  /** Downloads `url` to `file` (at most maxTarballBytes; stalls and the overall limit abort it); its sha256. */
  async function download(current: Job, url: string, file: string): Promise<string> {
    const stall = new AbortController();
    const signal = AbortSignal.any([current.abort.signal, closing.signal, stall.signal, AbortSignal.timeout(timeouts.downloadMs)]);
    const response = await request(url, { redirect: 'follow', signal });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      fail(`下载 Python 失败（HTTP ${response.status}）。`, `地址：${url}`);
    }
    const total = Number(response.headers.get('content-length')) || undefined;
    const hash = createHash('sha256');
    const out = await open(file, 'wx', 0o600);
    let received = 0;
    let shownAt = 0;
    let timer = setTimeout(() => stall.abort(), timeouts.stallMs);
    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        clearTimeout(timer);
        timer = setTimeout(() => stall.abort(), timeouts.stallMs);
        received += chunk.byteLength;
        if (received > maxTarballBytes) fail(`Python 压缩包超过 ${megabytes(maxTarballBytes)}，已停止下载。`, `地址：${url}`);
        hash.update(chunk);
        await out.write(chunk);
        if (performance.now() - shownAt > 1000) {
          shownAt = performance.now();
          log(current, `下载中 ${megabytes(received)}${total ? ` / ${megabytes(total)}` : ''}`);
        }
      }
    } catch (error) {
      if (error instanceof StepFailure || current.abort.signal.aborted || closing.signal.aborted) throw error;
      fail(stall.signal.aborted ? `下载 Python 超过 ${seconds(timeouts.stallMs)}没有收到数据（已收到 ${megabytes(received)}），已中止。`
        : `下载 Python 失败：${messageOf(error)}（已收到 ${megabytes(received)}）。`, `地址：${url}\n错误：${messageOf(error)}`);
    } finally {
      clearTimeout(timer);
      await out.close();
    }
    log(current, `下载完成 ${megabytes(received)}`);
    return hash.digest('hex');
  }

  function tar(current: Job, file: string, into: string): Promise<void> {
    return new Promise((resolve, reject) => {
      execFile('tar', ['-xzf', file, '-C', into, '--strip-components=1', '--no-same-owner', '--no-same-permissions'], {
        cwd: into, timeout: timeouts.commandMs * 5, killSignal: 'SIGKILL', maxBuffer: 256 * 1024,
        signal: AbortSignal.any([current.abort.signal, closing.signal]),
      }, (error, _stdout, stderr) => error
        ? reject(current.abort.signal.aborted ? error : new StepFailure(`解压 Python 失败：${messageOf(error)}`, cleanLine(String(stderr), home)))
        : resolve());
    });
  }

  /**
   * 国内镜像 for Python: the python-build-standalone tarball mise would take from github.com, from the mirror instead,
   * checked against the release's SHA256SUMS and unpacked where mise keeps its Python installs, then `mise use`.
   */
  async function adoptPython(current: Job): Promise<string> {
    const triple = pythonTriple(arch);
    if (!triple) fail(`python-build-standalone 没有此主机架构（${arch}）的版本。`);
    const release = await pythonRelease(current, current.version, triple);
    const target = join(dirs.data, 'installs', 'python', release.version);
    if (executable(join(target, 'bin', 'python3'))) {
      log(current, `Python ${release.version} 已安装`);
      return release.version;
    }
    log(current, `Python ${release.version}（python-build-standalone ${release.tag}）：${release.url}`);
    const scratch = join(dirs.data, `${scratchPrefix}${randomUUID()}`);
    try {
      await mkdir(join(scratch, 'python'), { recursive: true, mode: 0o700 });
      let sums: string;
      try { sums = (await fetchLimited(release.sums, maxSumsBytes, timeouts.listingMs, current.abort.signal)).toString('utf8'); }
      catch (error) {
        if (current.abort.signal.aborted) throw error;
        fail(`无法下载 Python ${release.version} 的校验文件：${messageOf(error)}。`, `地址：${release.sums}`);
      }
      const expected = sums.split('\n').map(line => /^([0-9a-f]{64})\s+\*?(\S+)$/.exec(line.trim()))
        .find(match => match?.[2] === release.file)?.[1];
      if (!expected) fail(`Python 镜像的 SHA256SUMS 里没有 ${release.file}，已拒绝安装。`, `地址：${release.sums}`);
      const tarball = join(scratch, 'python.tar.gz');
      const actual = await download(current, release.url, tarball);
      if (actual !== expected) {
        fail(`Python ${release.version} 的压缩包与 SHA256SUMS 不一致，已拒绝安装。`,
          `地址：${release.url}\n期望：${expected}\n实际：${actual}`);
      }
      log(current, `sha256 一致：${actual}`);
      log(current, '解压中…');
      await tar(current, tarball, join(scratch, 'python'));
      const python = join(scratch, 'python', 'bin', 'python3');
      const said = await new Promise<string>(resolve => execFile(python, ['--version'], { timeout: 30_000, env: { PATH: '/usr/bin:/bin' } },
        (error, stdout) => resolve(error ? `（${messageOf(error)}）` : String(stdout).trim())));
      if (said !== `Python ${release.version}`) fail(`解压出的 Python 报告「${said.slice(0, 120)}」，不是 ${release.version}。`);
      log(current, said);
      await mkdir(join(dirs.data, 'installs', 'python'), { recursive: true });
      await rename(join(scratch, 'python'), target);
      return release.version;
    } finally {
      await rm(scratch, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function perform(current: Job): Promise<void> {
    const { tool, version } = current;
    const known = tools?.value.find(row => row.id === tool);
    if (current.only) {
      if (tool === 'python' && current.mirror === 'china') {
        await adoptPython(current);
        return;
      }
      return runMise(current, ['install', spec(tool, version)], `安装 ${display(tool, version)}`);
    }
    if (current.action === 'install') {
      if (tool === 'python' && current.mirror === 'china') {
        const exact = await adoptPython(current);
        return runMise(current, ['use', '--global', spec(tool, exact)], `设置 ${display(tool, exact)}`);
      }
      return runMise(current, ['use', '--global', '--pin', spec(tool, version)], `安装 ${display(tool, version)}`);
    }
    if (current.action === 'default') return runMise(current, ['use', '--global', spec(tool, version)], `设置 ${display(tool, version)}`);
    // remove: the global request goes with its install (`mise unuse` prunes it); any other install just goes.
    const row = known?.installed.find(item => item.version === version);
    if (row?.requested) {
      await runMise(current, ['unuse', '--global', `${tool}@${row.requested}`], `删除 ${display(tool, version)}`);
      await refreshTools();
      if (!tools?.value.find(item => item.id === tool)?.installed.some(item => item.version === version)) return;
    }
    return runMise(current, ['uninstall', `${tool}@${version}`], `删除 ${display(tool, version)}`);
  }

  function launch(action: Action, tool: string, version: string, only = false): Job {
    const current: Job = { id: randomUUID(), action, tool, version, state: 'running', mirror, started: performance.now(),
      log: [], total: 0, abort: new AbortController(), ...(only && { only: true as const }) };
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = undefined;
    pendingLines = [];
    pendingFrom = 0;
    job = current;
    scheduleFlush(true);
    // The installed list is read again before the job reports its end, so a page never sees an end with the old list.
    current.done = perform(current).then(async () => {
      await refreshTools();
      current.state = 'done';
      log(current, '完成。');
    }, async (error: unknown) => {
      await refreshTools();
      if (current.abort.signal.aborted) {
        current.state = 'cancelled';
        current.error = closing.signal.aborted ? '主机正在关闭，已中止。' : '已取消。';
        log(current, current.error);
        return;
      }
      current.state = 'failed';
      current.error = error instanceof StepFailure ? error.message : `出错：${cleanLine(messageOf(error), home)}`;
      if (error instanceof StepFailure && error.detail) current.detail = error.detail;
      log(current, current.error);
      console.error(`[host-env] ${current.action} ${current.tool}@${current.version} 失败：${current.error}${current.detail ? `\n${current.detail}` : ''}`);
    }).finally(() => {
      current.ended = performance.now();
      scheduleFlush(true);
    });
    return current;
  }

  const running = () => job?.state === 'running';

  async function act(input: Data, verify: () => void): Promise<HostEnvStatus> {
    const { action } = input;
    const keys = Object.keys(input).sort().join(',');
    if (closing.signal.aborted) throw new HttpError(503, '主机正在关闭，请稍后再试。');
    if (action === 'cancel') {
      if (keys !== 'action') throw new HttpError(400, 'Expected only the action.');
      verify();
      const current = job;
      if (current?.state !== 'running') throw new HttpError(409, '没有进行中的操作。');
      current.abort.abort();
      await current.done;
      return status();
    }
    if (action === 'mirror') {
      if (keys !== 'action,mirror' || (input.mirror !== 'china' && input.mirror !== 'official')) {
        throw new HttpError(400, 'Expected mirror china or official.');
      }
      verify();
      await saveMirror(input.mirror);
      mirror = input.mirror;
      return status();
    }
    if (action !== 'install' && action !== 'remove' && action !== 'default') throw new HttpError(400, 'Unknown environment action.');
    if (keys !== 'action,tool,version' || typeof input.tool !== 'string' || !toolIds.has(input.tool) || !validToolVersion(input.version)) {
      throw new HttpError(400, 'Expected a supported tool and a version.');
    }
    const refused = issue();
    if (refused) throw new HttpError(409, refused);
    if (job?.state === 'running') throw new HttpError(409, `正在${actionLabel(job.action)} ${display(job.tool, job.version)}，请等它完成或取消。`);
    const tool = input.tool as ToolId;
    if (action !== 'install') {
      await refreshTools();
      if (!tools?.value.find(row => row.id === tool)?.installed.some(row => row.version === input.version)) {
        throw new HttpError(409, `${display(tool, input.version)} 没有安装。`);
      }
    }
    verify();
    // Another request may have started one while mise answered.
    if (running()) throw new HttpError(409, '另一个操作刚刚开始，请稍后再试。');
    launch(action, tool, input.version);
    return status();
  }

  /** GET (status, with the running or last operation and its log) and POST `{action, …}` of /api/host/env. */
  const handle: RouteHandler = async (req, res, url, { verify }) => {
    if (url.pathname !== route) return false;
    if (url.search) throw new HttpError(400, 'The environment route does not accept query parameters.');
    if (req.method === 'GET') {
      const body = await status();
      verify();
      json(res, 200, body);
      return true;
    }
    if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
    const input = await readJson(req, 1024);
    verify();
    json(res, 200, await act(input, verify));
    return true;
  };

  async function close(): Promise<void> {
    closing.abort();
    job?.abort.abort();
    await Promise.allSettled([job?.done]);
    if (flushTimer) clearTimeout(flushTimer);
  }

  /**
   * 重建环境: the versions `dir`'s own `.mise.toml` names (the global config's entries left out), each with whether mise
   * has it installed; no file is an empty list. The file stays untrusted (no MISE_TRUSTED_CONFIG_PATHS, MISE_YES=0, an
   * empty state directory of its own): one that needs trust (a template, [env], a hook) is refused by mise, so reading it
   * never runs a command.
   */
  async function declared(dir: string): Promise<{ tools: DeclaredTool[] } | { error: string }> {
    const file = join(dir, '.mise.toml');
    try { if (!statSync(file).isFile()) return { tools: [] }; } catch { return { tools: [] }; }
    const refused = issue();
    if (refused) return { error: refused };
    // Untrusted for real: mise's fixed environment carries MISE_YES=1 (installs answer its questions), which would also
    // answer its trust question — and a trusted file's templates run while it is read. So no for that question, and a
    // state directory of this read's own, empty: no trust the owner (or anything) recorded before counts, and none is
    // recorded now. Whether a version is installed is read from the data directory, unaffected.
    const scratchState = mkdtempSync(join(tmpdir(), 'pf-mise-read-'));
    let ran: Awaited<ReturnType<typeof quick>>;
    try { ran = await quick(['ls', '--current', '--json'], dir, { MISE_YES: '0', MISE_STATE_DIR: scratchState }); }
    finally { rmSync(scratchState, { recursive: true, force: true }); }
    let parsed: Data | undefined;
    try { parsed = ran.code === 0 ? record(JSON.parse(ran.stdout || '{}')) : undefined; } catch { parsed = undefined; }
    if (!parsed) {
      if (/are not trusted/.test(ran.stderr)) {
        return { error: '.mise.toml 里有要信任才能读的内容（模板、[env] 或钩子），列清单时不读它：只写 [tools] 的版本号，或者在终端里自己 mise install。' };
      }
      const lines = `${ran.stderr}`.trim().split('\n').filter(line => !/Run with --verbose|^mise ERROR Version:/.test(line));
      const said = cleanLine(lines.find(line => /ERROR/.test(line)) ?? lines.at(-1) ?? '', home);
      return { error: `无法读取 .mise.toml 声明的版本（mise ls${ran.code !== null ? ` 退出码 ${ran.code}` : ''}` +
        `${said ? `：${said}` : ran.error ? `：${ran.error}` : ''}）。` };
    }
    // mise names a file by its real path: `dir` may be reached through a symbolic link, so both sides are compared resolved.
    const real = (path: unknown) => { try { return typeof path === 'string' ? realpathSync(path) : undefined; } catch { return undefined; } };
    const own = real(file);
    const out: DeclaredTool[] = [];
    for (const [tool, entries] of Object.entries(parsed)) {
      if (!/^[a-z0-9][a-z0-9._:/-]{0,63}$/.test(tool) || !Array.isArray(entries)) continue;
      for (const entry of entries.map(record)) {
        if (!entry || !own || real(record(entry.source)?.path) !== own || !validToolVersion(entry.requested_version)) continue;
        const version = validToolVersion(entry.version) ? entry.version : entry.requested_version;
        out.push({ tool, requested: entry.requested_version, version, installed: entry.installed === true });
      }
    }
    return { tools: out };
  }

  /**
   * 重建环境: installs `tool@version` without touching the global config, as one job of this page (refused, 409, as its
   * install is: a host that installs nothing, an operation running); answers the job once it has ended. `signal` cancels
   * that job — the one this call started, never another.
   */
  async function installOnly(tool: string, version: string, signal?: AbortSignal): Promise<HostEnvJob> {
    if (closing.signal.aborted) throw new HttpError(503, '主机正在关闭，请稍后再试。');
    if (!/^[a-z0-9][a-z0-9._:/-]{0,63}$/.test(tool) || !validToolVersion(version)) throw new HttpError(400, 'Expected a tool and a version.');
    const refused = issue();
    if (refused) throw new HttpError(409, refused);
    const current = job;
    if (current?.state === 'running') {
      throw new HttpError(409, `正在${actionLabel(current.action)} ${display(current.tool, current.version)}，请等它完成或取消。`);
    }
    const started = launch('install', tool, version, true);
    // `signal` (the rebuild's cancel) stops this job only, as its 取消 here would.
    const stop = () => started.abort.abort();
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
    try { await started.done; } finally { signal?.removeEventListener('abort', stop); }
    return jobView(started);
  }

  return { handle, status, act, declared, installOnly, close, get busy() { return job?.state === 'running'; } };
}

const actionLabel = (action: Action) => action === 'install' ? '安装' : action === 'remove' ? '删除' : '设置';
