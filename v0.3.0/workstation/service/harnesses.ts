import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, lstatSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { mkdir, mkdtemp, open, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { contains } from './config.ts';
import { record } from './http.ts';
import type { Harness } from './store.ts';

// Pi and Claude Code are ordinary user installs under the user prefix `$HOME/.local`: npm puts the package in
// `~/.local/lib/node_modules/<package>` and the command is `~/.local/bin/<pi|claude>` (the image's PATH includes
// it, so the pf daemon finds the same harness). Their configuration stays in the default `~/.pi/agent` and
// `~/.claude`. Settings → install/update checks and upgrades this one installation in place. Any other command at
// `~/.local/bin/<id>` (Claude's official installer links it to `~/.local/share/claude/versions/<v>`) belongs to
// whoever installed it: the workstation reports its version and never replaces it.
// Initialize and update both install the newest supported release npm has; there is no pinned install version.
// npm is the host's chosen registry (Settings → Harness → npm 源, kept in <state>/harness-registry.json): npmmirror by
// default, the official registry, or an https address of the owner's. The service downloads the harness's own package
// from it and checks the tarball against the official registry's dist.integrity before npm installs it (its
// dependencies come from the chosen registry as they are); when the official registry cannot be reached it checks it
// against the chosen registry's own integrity and says so in the log.
const ids = ['pi', 'claude'] as const;
const labels = { pi: 'Pi', claude: 'Claude Code' } as const;
/**
 * The oldest supported release of each harness, within its major version (Pi 1.x, Claude Code 2.x): the adapters
 * are tested from Pi 1.4.0 on, and Claude Code 2.1.326 is the first that answers `get_context_usage`.
 */
export const minimumHarnessVersions = { pi: '1.4.0', claude: '2.1.326' } as const;
const fixedPath = '/usr/local/bin:/usr/bin:/bin';
/** The registries Settings names; any other choice is an https address of the owner's. */
export const npmRegistries = { npmmirror: 'https://registry.npmmirror.com/', npmjs: 'https://registry.npmjs.org/' } as const;
const officialRegistry = npmRegistries.npmjs;
const registryFile = 'harness-registry.json';
export type RegistryChoice = { choice: 'npmmirror' | 'npmjs' | 'custom'; url: string };
const run = promisify(execFile);
const unavailable = (id: Harness) => `${labels[id]} 的命令没有报告受支持的版本。`;
const checkFailed = (id: Harness, from: string) => `无法从 npm 源 ${new URL(from).host} 查询 ${labels[id]} 的最新受支持版本` +
  `（不低于 ${minimumHarnessVersions[id]}），请检查主机网络或在下方换一个 npm 源后重试。`;
const tooOld = (id: Harness, version: string) => `已安装的 ${labels[id]} ${version} 低于最低支持版本 ${minimumHarnessVersions[id]}。`;
// A slow registry (a large native package over a slow link) gets ten minutes for the download and as much for npm.
const npmTimeoutMs = 600_000;
// Pi's first start compiles its bundle (Node's compile cache lives in a TMPDIR the check makes afresh): 4–6 s on a slow
// arm64 (QEMU), well under a second natively. The check allows 30 s.
const probeTimeoutMs = 30_000;
const tarballLimit = 2 * 1024 * 1024 * 1024;

/**
 * The registry a choice names: `npmmirror`, `npmjs`, or an https address without credentials, normalized to its root
 * (query and fragment dropped, the path ending in one `/`); undefined for anything else.
 */
export function registryUrl(input: unknown): string | undefined {
  if (input === 'npmmirror' || input === 'npmjs') return npmRegistries[input];
  if (typeof input !== 'string' || !input.trim() || input.length > 512) return;
  let url: URL;
  try { url = new URL(input.trim()); } catch { return; }
  if (url.protocol !== 'https:' || url.username || url.password || !url.hostname) return;
  url.search = '';
  url.hash = '';
  url.pathname = url.pathname.replace(/\/*$/, '/');
  return url.href;
}

export function registryChoice(url: string): RegistryChoice {
  return { choice: url === npmRegistries.npmmirror ? 'npmmirror' : url === npmRegistries.npmjs ? 'npmjs' : 'custom', url };
}

/**
 * Why an install or update failed: `error` is the one line Settings shows under 「安装失败」 / 「更新失败」, `detail` what its
 * 「复制详情」 copies — the step, its error and the redacted end of the tool's output. Both also go to the host's log.
 */
type Failure = { error: string; detail?: string };
class StepFailure extends Error {
  // A plain field: the station runs with Node's type stripping, which has no parameter properties.
  readonly failure: Failure;
  constructor(failure: Failure) {
    super(failure.error);
    this.failure = failure;
  }
}
function fail(error: string, detail?: string): never {
  throw new StepFailure({ error, ...(detail ? { detail } : {}) });
}
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error)).split('\n')[0].slice(0, 300);
const detailLines = 40;

/**
 * The last lines of a tool's output, for a failure's detail: the scratch and HOME paths shortened, and anything that
 * looks like a credential (npm auth settings, tokens, a password in a URL, an Authorization value) masked.
 */
export function redactedTail(text: string, paths: readonly [string | undefined, string][] = []): string {
  let out = text;
  for (const [path, label] of paths) if (path && path.length > 1) out = out.replaceAll(path, label);
  out = out.replace(/((?:_authToken|_auth|_password|authToken|token|password|secret)\s*[=:]\s*)\S+/gi, '$1***')
    .replace(/(\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1***@')
    .replace(/\bnpm_[A-Za-z0-9]{16,}\b/g, 'npm_***')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ***');
  return out.split('\n').map(line => line.trimEnd()).filter(Boolean).slice(-detailLines).join('\n').slice(-8000);
}

/** A failed `npm install` (execFile's error): its exit, its own first error lines, and the end of what it printed. */
function npmFailure(error: unknown, spec: string, paths: readonly [string | undefined, string][]): Failure {
  if (error instanceof StepFailure) return error.failure;
  const failed = error as NodeJS.ErrnoException & { code?: number | string | null; signal?: string | null; killed?: boolean;
    stdout?: string; stderr?: string };
  const stderr = typeof failed.stderr === 'string' ? failed.stderr : '';
  const stdout = typeof failed.stdout === 'string' ? failed.stdout : '';
  const npmLines = [...new Set(stderr.split('\n').map(line => line.trim())
    .filter(line => /^npm (?:ERR!|error) \S/.test(line)).map(line => line.replace(/^npm (?:ERR!|error) /, '')))].slice(0, 2);
  const said = npmLines.length ? `：${redactedTail(npmLines.join('；'), paths).replaceAll('\n', '；').slice(0, 240)}` : '';
  const reason = failed.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'npm install 的输出超出上限，已中止。'
    : failed.name === 'AbortError' ? 'npm install 已中止（主机正在关闭）。'
    : failed.killed ? `npm install 超过 ${npmTimeoutMs / 1000} 秒没有完成，已中止${said}。`
    : typeof failed.code === 'number' ? `npm install 失败（退出码 ${failed.code}）${said}。`
    : failed.signal ? `npm install 被信号 ${failed.signal} 结束${said}。`
    : `npm install 失败：${redactedTail(messageOf(error), paths)}`;
  const output = redactedTail(`${stdout}\n${stderr}`, paths);
  return { error: reason, detail: [`步骤：npm install ${spec}`, `错误：${redactedTail(messageOf(error), paths)}`,
    ...(output ? ['--- npm 输出末尾 ---', output] : [])].join('\n') };
}

type Package = { name: string; binary: string };
const piPackage: Package = { name: '@earendil-works/pi-coding-agent', binary: 'dist/bundle/cli.js' };
function packageFor(id: Harness): Package | undefined {
  if (id === 'pi') return piPackage;
  // The workstation runtime is Linux/glibc. Use the native package directly so
  // the wrapper's postinstall script is unnecessary; it declares no command, so
  // the service links ~/.local/bin/claude itself.
  if (process.platform === 'linux' && (process.arch === 'x64' || process.arch === 'arm64')) {
    return { name: `@anthropic-ai/claude-code-linux-${process.arch}`, binary: 'claude' };
  }
}

/** The command link of a workstation (npm) installation, relative to ~/.local/bin. */
function linkTarget(pkg: Package): string {
  return join('..', 'lib', 'node_modules', pkg.name, pkg.binary);
}

function foreignInstall(id: Harness): string {
  return `~/.local/bin/${id} 不是主机安装的，请按原方式更新，或移走后由主机安装。`;
}

export type HarnessExecutable = (id: Harness) => string | undefined;
type UpdateResult = { updateStatus: 'up-to-date' | 'updated' | 'failed'; error?: string; detail?: string };
/** `startedAt`: when an install or update in progress began (epoch ms), for the page's elapsed time. */
type Row = { id: Harness; state: 'missing' | 'installing' | 'ready' | 'failed'; version?: string; error?: string; detail?: string;
  updateStatus?: UpdateResult['updateStatus'] | 'updating'; startedAt?: number };
/**
 * Installs `spec` (`<name>@<version>`) from its verified `tarball` globally under `prefix` (npm's `--global --prefix`),
 * its dependencies from `registry`, using `scratch` for npm's cache and config.
 */
type Installer = (target: { spec: string; tarball: string; registry: string }, prefix: string, scratch: string,
  signal: AbortSignal) => Promise<void>;
/** A release on the chosen registry: its version and where its tarball is, with the integrity the registry gives. */
type Release = { version: string; tarball: string; integrity?: string };
type UpdateBlock = () => string | undefined;

/** A stable release of the harness's major version (Pi 1.x, Claude Code 2.x). */
function releaseVersion(id: Harness, version: unknown): version is string {
  return typeof version === 'string' && /^(1|2)\.(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})$/.test(version) &&
    version.startsWith(id === 'pi' ? '1.' : '2.');
}

function supportedVersion(id: Harness, version: unknown): version is string {
  return releaseVersion(id, version) && compareVersions(version, minimumHarnessVersions[id]) >= 0;
}

function compareVersions(a: string, b: string): number {
  const [, aMinor, aPatch] = a.split('.').map(Number);
  const [, bMinor, bPatch] = b.split('.').map(Number);
  return aMinor - bMinor || aPatch - bPatch;
}

/** A registry's (abbreviated) metadata of `pkg`; undefined for an answer that is not it. Throws when unreachable. */
async function packument(pkg: Package, registry: string, signal: AbortSignal, request: typeof fetch) {
  // Node's fetch keeps no HTTP cache, so every lookup reaches the registry (Node's RequestInit has no `cache` field).
  const response = await request(new URL(encodeURIComponent(pkg.name), registry), {
    headers: { accept: 'application/vnd.npm.install-v1+json' }, redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}`);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 8 * 1024 * 1024) {
      await reader.cancel();
      return;
    }
    chunks.push(value);
  }
  const metadata = record(JSON.parse(Buffer.concat(chunks, size).toString('utf8')));
  const versions = record(metadata?.versions);
  return metadata?.name === pkg.name && versions ? { versions, latest: record(metadata['dist-tags'])?.latest } : undefined;
}

/** The newest supported release on `registry`, with its tarball; undefined when the registry cannot tell. */
async function latestRelease(id: Harness, pkg: Package, registry: string, signal: AbortSignal, request: typeof fetch): Promise<Release | undefined> {
  const metadata = await packument(pkg, registry, signal, request);
  if (!metadata) return;
  const { versions, latest } = metadata;
  const version = supportedVersion(id, latest) && Object.hasOwn(versions, latest) ? latest
    : Object.keys(versions).filter(candidate => supportedVersion(id, candidate)).sort(compareVersions).at(-1);
  const dist = version ? record(record(versions[version])?.dist) : undefined;
  if (!version || typeof dist?.tarball !== 'string') return;
  return { version, tarball: dist.tarball, ...(typeof dist.integrity === 'string' ? { integrity: dist.integrity } : {}) };
}

/**
 * The official registry's dist.integrity of `pkg@version`: `{ integrity }`, `{ missing }` when the official registry
 * answers without that release (or without its integrity), `{ unreachable }` when it cannot be asked.
 */
async function officialIntegrity(pkg: Package, version: string, signal: AbortSignal, request: typeof fetch) {
  let metadata;
  try { metadata = await packument(pkg, officialRegistry, signal, request); }
  catch (error) { return { unreachable: messageOf(error) }; }
  const integrity = record(record(metadata?.versions[version])?.dist)?.integrity;
  return typeof integrity === 'string' ? { integrity } : { missing: true as const };
}

/** The sha512 (or, for an old release, sha1) digests an SRI string names, as `algorithm-base64`. */
function integrityDigests(integrity: string): string[] {
  return integrity.split(/\s+/).filter(token => /^(sha512|sha1)-[A-Za-z0-9+/]+=*$/.test(token));
}

/** Downloads `url` (https, redirects allowed) to `file`, at most tarballLimit bytes; its sha512 and sha1 in SRI form. */
async function downloadTarball(url: string, file: string, signal: AbortSignal, request: typeof fetch): Promise<string[]> {
  if (new URL(url).protocol !== 'https:') fail(`主包的下载地址不是 https：${url.slice(0, 200)}`);
  const response = await request(url, { redirect: 'follow', signal: AbortSignal.any([signal, AbortSignal.timeout(npmTimeoutMs)]) });
  if (!response.ok || !response.body || new URL(response.url || url).protocol !== 'https:') {
    await response.body?.cancel();
    fail(`下载主包失败（HTTP ${response.status}）：${url.slice(0, 200)}`);
  }
  const sha512 = createHash('sha512');
  const sha1 = createHash('sha1');
  const out = await open(file, 'wx', 0o600);
  let size = 0;
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > tarballLimit) fail('主包超过 2 GiB，已停止下载。');
      sha512.update(chunk);
      sha1.update(chunk);
      await out.write(chunk);
    }
  } finally { await out.close(); }
  return [`sha512-${sha512.digest('base64')}`, `sha1-${sha1.digest('base64')}`];
}

function executableFile(candidate: string): string | undefined {
  try {
    const bin = realpathSync(candidate);
    if (!statSync(bin).isFile()) return;
    accessSync(bin, constants.X_OK);
    return bin;
  } catch { return; }
}

function systemExecutable(candidate: string): string | undefined {
  const bin = executableFile(candidate);
  if (!bin) return;
  // npm itself must come from a root-controlled tree.
  for (let path = bin; ; path = dirname(path)) {
    const { mode, uid } = lstatSync(path);
    if (uid !== 0 || (mode & 0o022)) return;
    if (path === '/') return bin;
  }
}

/** PF_STATION_PI / PF_STATION_CLAUDE name a harness the workstation does not manage (tests, development). */
function overrideOf(id: Harness): string | undefined {
  return (id === 'pi' ? process.env.PF_STATION_PI : process.env.PF_STATION_CLAUDE)?.trim() || undefined;
}

function overrideExecutable(override: string): string | undefined {
  if (override.includes('/')) return executableFile(resolve(override));
  for (const dir of (process.env.PATH ?? fixedPath).split(delimiter).filter(path => isAbsolute(path))) {
    const bin = executableFile(join(dir, override));
    if (bin) return bin;
  }
}

function toolPath(): string {
  return `${dirname(realpathSync(process.execPath))}:${fixedPath}`;
}

async function installWithNpm({ tarball, registry }: { tarball: string; registry: string }, prefix: string, scratch: string,
  signal: AbortSignal) {
  if (!process.getuid?.()) fail('主机以 root 运行，不能安装 Harness。');
  const candidates = ['/usr/local/bin/npm', '/usr/bin/npm'];
  const npm = candidates.map(systemExecutable).find(Boolean);
  if (!npm) {
    // Each candidate's path up from its target: whose it is and its mode, which systemExecutable requires root's.
    const found = candidates.map(candidate => `${candidate}: ${npmPathFacts(candidate)}`).join('\n');
    fail('主机里没有可用的 npm（/usr/local/bin/npm 或 /usr/bin/npm 须是 root 的、不可被他人写的文件）。', `步骤：查找 npm\n${found}`);
  }
  await run(process.execPath, [npm, 'install', '--global', '--prefix', prefix, '--cache', join(scratch, 'cache'),
    `--registry=${registry}`, `--userconfig=${join(scratch, 'user.npmrc')}`,
    `--globalconfig=${join(scratch, 'global.npmrc')}`,
    '--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier', '--omit=dev', '--fetch-retries=1', tarball], {
    cwd: scratch, env: cleanEnv(scratch), signal, timeout: npmTimeoutMs, killSignal: 'SIGKILL', maxBuffer: 128 * 1024,
  });
}

/** `uid mode path` of each directory from an npm candidate's target up to /, or why there is none. */
function npmPathFacts(candidate: string): string {
  try {
    const facts: string[] = [];
    for (let path = realpathSync(candidate); ; path = dirname(path)) {
      const { mode, uid } = lstatSync(path);
      facts.push(`${uid} ${(mode & 0o777).toString(8)} ${path}`);
      if (path === '/') return facts.join('；');
    }
  } catch (error) { return messageOf(error); }
}

function cleanEnv(home: string): NodeJS.ProcessEnv {
  return { PATH: toolPath(), HOME: home, TMPDIR: home, LC_ALL: 'C.UTF-8', PI_OFFLINE: '1', PI_TELEMETRY: '0',
    DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
}

const versionArgs = (id: Harness) => id === 'pi' ? ['--offline', '--version'] : ['--version'];
type VersionReply = { stdout: string } | { error: unknown };

async function versionReply(id: Harness, bin: string, home: string, signal?: AbortSignal, timeoutMs = probeTimeoutMs): Promise<VersionReply> {
  try {
    return { stdout: (await run(bin, versionArgs(id), {
      cwd: '/', env: cleanEnv(home), signal, timeout: timeoutMs, maxBuffer: 4096, killSignal: 'SIGKILL',
    })).stdout };
  } catch (error) { return { error }; }
}

function replyVersion(id: Harness, reply: VersionReply): string | undefined {
  const version = /^(\d+\.\d+\.\d+)(?: \(Claude Code\))?$/.exec('stdout' in reply ? reply.stdout.trim() : '')?.[1];
  // A release older than the minimum is reported as such; anything else is no harness.
  return releaseVersion(id, version) ? version : undefined;
}

/** Why a freshly installed command did not answer `version` to its version check. */
function probeFailure(id: Harness, version: string, reply: VersionReply, paths: readonly [string | undefined, string][],
  timeoutMs: number): Failure {
  const command = `${id} ${versionArgs(id).join(' ')}`;
  if ('stdout' in reply) {
    const said = redactedTail(reply.stdout, paths).replaceAll('\n', ' ').slice(0, 120);
    return { error: `装好的 ${labels[id]} 运行「${command}」报告的是「${said || '（空）'}」，不是 ${version}。`,
      detail: `步骤：版本检查\n命令：~/.local/bin/${command}\n输出：${redactedTail(reply.stdout, paths)}` };
  }
  const failed = reply.error as { killed?: boolean; code?: number | string | null; stderr?: string };
  const error = failed.killed ? `装好的 ${labels[id]} 运行「${command}」超过 ${timeoutMs / 1000} 秒没有结束。`
    : typeof failed.code === 'number' ? `装好的 ${labels[id]} 运行「${command}」失败（退出码 ${failed.code}）。`
    : `装好的 ${labels[id]} 无法运行「${command}」：${redactedTail(messageOf(reply.error), paths)}`;
  const output = redactedTail(typeof failed.stderr === 'string' ? failed.stderr : '', paths);
  return { error, detail: [`步骤：版本检查（期望 ${version}）`, `命令：~/.local/bin/${command}`,
    `错误：${redactedTail(messageOf(reply.error), paths)}`, ...(output ? ['--- 输出末尾 ---', output] : [])].join('\n') };
}

/** The chosen registry in `<state>/harness-registry.json` (`{"registry":"https://…/"}`); npmmirror when none or unreadable. */
function savedRegistry(state?: string): string {
  if (!state) return npmRegistries.npmmirror;
  try {
    return registryUrl(record(JSON.parse(readFileSync(join(state, registryFile), 'utf8')))?.registry) ?? npmRegistries.npmmirror;
  } catch { return npmRegistries.npmmirror; }
}

/** Replaces harness-registry.json (0600, a new file renamed into place). */
async function saveRegistry(state: string, url: string): Promise<void> {
  const path = join(state, registryFile);
  const pending = `${path}.${process.pid}-${Date.now()}`;
  try {
    await writeFile(pending, `${JSON.stringify({ registry: url })}\n`, { mode: 0o600, flag: 'wx' });
    await rename(pending, path);
  } finally { await rm(pending, { force: true }); }
}

/** `state`: where the chosen npm registry is kept (harness-registry.json); without one the choice lives in memory. */
export function createHarnesses({ workspace, state }: { workspace: string; state?: string },
  install: Installer = installWithNpm, request: typeof fetch = fetch, home = homedir(), { probeTimeout = probeTimeoutMs } = {}) {
  const prefix = join(home, '.local');
  const jobs = new Map<Harness, { pending: Promise<void>; previousVersion?: string; startedAt: number }>();
  let registry = savedRegistry(state);
  const probes = new Map<string, Promise<string | undefined>>();
  const failures = new Map<Harness, Failure>();
  const updates = new Map<Harness, UpdateResult>();
  const abort = new AbortController();
  const settled = new Set<() => void>();
  const command = (id: Harness) => join(prefix, 'bin', id);
  // Session tools write inside the workspace; the harness they run must live outside it.
  const separate = () => isAbsolute(home) && !contains(workspace, prefix) && !contains(prefix, workspace);

  const executable: HarnessExecutable = id => {
    const override = overrideOf(id);
    if (override) return overrideExecutable(override);
    const bin = executableFile(command(id));
    return bin && separate() && !contains(workspace, bin) ? bin : undefined;
  };

  /** Changes whenever the executable is replaced, even in place: an update keeps the path but not the inode. */
  function revision(id: Harness): string | undefined {
    const bin = executable(id);
    if (!bin) return;
    try {
      const info = statSync(bin, { bigint: true });
      return `${bin}\0${info.ino}\0${info.mtimeNs}\0${info.ctimeNs}`;
    } catch { return; }
  }

  function inspect(id: Harness, bin: string) {
    const key = `${id}:${revision(id) ?? bin}`;
    let pending = probes.get(key);
    if (!pending) {
      // The probe needs neither account state nor access to the real HOME.
      pending = versionReply(id, bin, '/dev/null', abort.signal, probeTimeout).then(reply => replyVersion(id, reply))
        .finally(() => probes.delete(key));
      probes.set(key, pending);
    }
    return pending;
  }

  async function detected(id: Harness): Promise<Row> {
    const bin = executable(id);
    const version = bin ? await inspect(id, bin) : undefined;
    if (supportedVersion(id, version)) return { id, state: 'ready', version };
    const present = bin || overrideOf(id) || lstatSync(command(id), { throwIfNoEntry: false });
    const failure = failures.get(id) ?? (version ? { error: tooOld(id, version) } : present ? { error: unavailable(id) } : undefined);
    return failure ? { id, state: 'failed', ...failure } : { id, state: 'missing' };
  }

  function installing(id: Harness): Row | undefined {
    const job = jobs.get(id);
    if (!job) return;
    return job.previousVersion
      ? { id, state: 'installing', version: job.previousVersion, updateStatus: 'updating', startedAt: job.startedAt }
      : { id, state: 'installing', startedAt: job.startedAt };
  }

  async function status(id: Harness): Promise<Row> {
    const active = installing(id);
    if (active) return active;
    const row = await detected(id);
    return installing(id) ?? { ...row, ...updates.get(id) };
  }

  /** Points ~/.local/bin/<id> at the package's command (atomically; npm already does this for Pi). */
  function link(id: Harness, pkg: Package) {
    const target = linkTarget(pkg);
    const path = command(id);
    try { if (readlinkSync(path) === target) return; } catch { /* missing or not a link */ }
    const next = `${path}.${process.pid}-${Date.now()}`;
    try {
      symlinkSync(target, next);
      renameSync(next, path);
    } finally { rmSync(next, { force: true }); }
  }

  /**
   * Installs `release` of the chosen registry `from` step by step: its verified tarball, npm, the link, the version
   * check. A failed step throws a StepFailure that says which one and why (and when the official check was skipped).
   */
  async function installVersion(id: Harness, pkg: Package, release: Release, from: string) {
    let scratch: string | undefined;
    let note: string | undefined;
    const { version } = release;
    const spec = `${pkg.name}@${version}`;
    const paths = (): [string | undefined, string][] => [[scratch, '<临时目录>'], [home, '~']];
    try {
      if (!separate()) fail(`${labels[id]} 的安装目录 ~/.local 必须在工作空间之外。`);
      await mkdir(join(prefix, 'bin'), { recursive: true, mode: 0o755 })
        .catch(error => fail(`无法创建 ~/.local/bin：${redactedTail(messageOf(error), paths())}`));
      scratch = await mkdtemp(join(tmpdir(), 'pf-harness-')).catch(error => fail(`无法创建临时目录：${messageOf(error)}`));
      const tarball = join(scratch, 'package.tgz');
      note = await verifiedTarball(id, pkg, release, from, tarball, paths());
      await install({ spec, tarball, registry: from }, prefix, scratch, abort.signal)
        .catch(error => { throw new StepFailure(npmFailure(error, spec, paths())); });
      abort.signal.throwIfAborted();
      try { link(id, pkg); } catch (error) { fail(`无法创建 ~/.local/bin/${id} 链接：${redactedTail(messageOf(error), paths())}`); }
      const bin = executable(id);
      if (!bin) fail(`装好后 ~/.local/bin/${id} 不是可执行文件。`, `步骤：查找命令\n链接：~/.local/bin/${id} -> ${linkTarget(pkg)}`);
      const reply = await versionReply(id, bin, scratch, abort.signal, probeTimeout);
      if (replyVersion(id, reply) !== version) throw new StepFailure(probeFailure(id, version, reply, paths(), probeTimeout));
    } catch (error) {
      // A later step's failure also says the tarball was only checked against the chosen registry.
      if (note && error instanceof StepFailure) throw new StepFailure({ ...error.failure, detail: `${error.failure.detail ?? ''}\n${note}`.trim() });
      throw error;
    } finally {
      if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Downloads the release's own tarball from the chosen registry `from` to `file` and checks it against the official
   * registry's dist.integrity. When the official registry cannot be reached it checks it against `from`'s own integrity
   * and returns the note that says so; a mismatch, or a release the official registry does not have, fails.
   */
  async function verifiedTarball(id: Harness, pkg: Package, release: Release, from: string, file: string,
    paths: readonly [string | undefined, string][]): Promise<string | undefined> {
    const spec = `${pkg.name}@${release.version}`;
    const official = from === officialRegistry && release.integrity ? { integrity: release.integrity }
      : await officialIntegrity(pkg, release.version, abort.signal, request);
    if ('missing' in official) {
      fail(`官方源 registry.npmjs.org 没有 ${spec} 的校验值，已拒绝安装。`, `步骤：核对官方源\n所选源：${from}`);
    }
    const note = 'unreachable' in official ? `未能与官方源核对（${official.unreachable}），按所选源 ${from} 的校验值核对。` : undefined;
    const expected = 'integrity' in official ? official.integrity : release.integrity;
    if (!expected || !integrityDigests(expected).length) {
      fail(`所选源没有给出 ${spec} 的校验值${note ? '，且未能与官方源核对' : ''}，已拒绝安装。`, `步骤：核对主包\n所选源：${from}${note ? `\n${note}` : ''}`);
    }
    const digests = await downloadTarball(release.tarball, file, abort.signal, request).catch((error: unknown) => {
      if (error instanceof StepFailure) throw error;
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      return fail(timedOut ? `下载主包超过 ${npmTimeoutMs / 1000} 秒没有完成，已中止。` : `下载主包失败：${redactedTail(messageOf(error), paths)}`,
        `步骤：下载主包 ${spec}\n地址：${release.tarball}\n错误：${redactedTail(messageOf(error), paths)}`);
    });
    if (!integrityDigests(expected).some(digest => digests.includes(digest))) {
      fail(`${spec} 的主包与${note ? '所选源' : '官方源'}的校验值不一致，已拒绝安装。`,
        `步骤：核对主包\n所选源：${from}\n地址：${release.tarball}\n期望：${expected}\n实际：${digests[0]}${note ? `\n${note}` : ''}`);
    }
    if (note) console.warn(`[harnesses] ${labels[id]} ${spec}：${note}`);
    return note;
  }

  /** The failure of an install or update for Settings, also written to the host's log. */
  function failed(id: Harness, action: '安装' | '更新', error: unknown): Failure {
    const failure = error instanceof StepFailure ? error.failure
      : { error: `${action}时出错：${redactedTail(messageOf(error), [[home, '~']])}` };
    console.error(`[harnesses] ${labels[id]} ${action}失败：${failure.error}${failure.detail ? `\n${failure.detail}` : ''}`);
    return failure;
  }

  /** Something at ~/.local/bin/<id> other than the link npm or this workstation makes there. */
  function foreign(id: Harness): boolean {
    const path = command(id);
    try {
      if (!lstatSync(path, { throwIfNoEntry: false })) return false;
      const pkg = packageFor(id);
      return !pkg || readlinkSync(path) !== linkTarget(pkg);
    } catch { return true; }
  }

  function unmanaged(id: Harness) {
    if (overrideOf(id)) return `This harness is set by ${id === 'pi' ? 'PF_STATION_PI' : 'PF_STATION_CLAUDE'}; manage it outside the workstation.`;
    if (foreign(id)) return foreignInstall(id);
  }

  /** The newest supported release on npm, which both the first install and an update take; undefined when npm cannot tell. */
  function newestRelease(id: Harness, pkg: Package, from: string) {
    return latestRelease(id, pkg, from, abort.signal, request).catch(() => undefined);
  }

  async function performInstall(id: Harness) {
    const pkg = packageFor(id);
    if (!pkg) {
      failures.set(id, { error: `此平台不支持安装 ${labels[id]}。` });
      return;
    }
    // No fallback: without an answer from the chosen registry nothing is installed.
    const from = registry;
    const release = await newestRelease(id, pkg, from);
    if (!release) {
      failures.set(id, { error: checkFailed(id, from) });
      return;
    }
    await installVersion(id, pkg, release, from).catch(error => failures.set(id, failed(id, '安装', error)));
  }

  function startJob(id: Harness, task: Promise<void>, previousVersion?: string) {
    jobs.set(id, { pending: task.finally(() => {
      jobs.delete(id);
      for (const listener of settled) listener();
    }), previousVersion, startedAt: Date.now() });
  }

  async function initialize(id: Harness, authorize: () => void): Promise<void> {
    if (jobs.has(id)) return;
    const current = await detected(id);
    authorize();
    if (current.state === 'ready' || jobs.has(id)) return;
    const refused = unmanaged(id);
    if (refused) {
      failures.set(id, { error: refused });
      return;
    }
    failures.delete(id);
    updates.delete(id);
    startJob(id, performInstall(id));
  }

  function failUpdate(id: Harness, failure: string | Failure) {
    updates.set(id, { updateStatus: 'failed', ...typeof failure === 'string' ? { error: failure } : failure });
  }

  async function performUpdate(id: Harness, pkg: Package, previousVersion: string, checkSessions: UpdateBlock) {
    const from = registry;
    const release = await newestRelease(id, pkg, from);
    if (!release) return failUpdate(id, checkFailed(id, from));
    if (compareVersions(release.version, previousVersion) <= 0) {
      updates.set(id, { updateStatus: 'up-to-date' });
      return;
    }
    // The installation is replaced in place, so the session guard runs before npm touches it.
    const blocked = checkSessions();
    if (blocked) return failUpdate(id, blocked);
    try {
      await installVersion(id, pkg, release, from);
      updates.set(id, { updateStatus: 'updated' });
    } catch (error) {
      failUpdate(id, failed(id, '更新', error));
    }
  }

  async function update(id: Harness, authorize: () => void, checkSessions: UpdateBlock): Promise<void> {
    if (jobs.has(id)) return;
    const current = await detected(id);
    authorize();
    if (jobs.has(id)) return;
    const refused = unmanaged(id);
    if (refused) return failUpdate(id, refused);
    const pkg = packageFor(id);
    if (!pkg) return failUpdate(id, `此平台不支持更新 ${labels[id]}。`);
    if (current.state !== 'ready' || !current.version) return failUpdate(id, `请先装好 ${labels[id]} 再更新。`);
    startJob(id, performUpdate(id, pkg, current.version, checkSessions), current.version);
  }

  async function snapshot() { return { harnesses: await Promise.all(ids.map(status)), registry: registryChoice(registry) }; }

  /**
   * Chooses the npm registry for later installs, updates and lookups (an install in progress keeps its own): `npmmirror`,
   * `npmjs`, or an https address (registryUrl). Returns the reason it refused one, or undefined.
   */
  async function setRegistry(choice: unknown, authorize: () => void): Promise<string | undefined> {
    const url = registryUrl(choice);
    if (!url) return '请填写 https 开头的 npm 源地址（不含用户名和密码）。';
    authorize();
    if (state) await saveRegistry(state, url);
    registry = url;
  }
  async function close() {
    abort.abort();
    const pendingJobs = [...jobs.values()].map(job => job.pending);
    await Promise.allSettled([...pendingJobs, ...probes.values()]);
  }
  /** `listener` runs when an install or update has ended, whatever its outcome. */
  const onSettled = (listener: () => void) => { settled.add(listener); };
  return { executable, revision, initialize, update, snapshot, setRegistry, close, onSettled, get busy() { return jobs.size > 0; } };
}
