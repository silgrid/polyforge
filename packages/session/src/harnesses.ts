import { execFile } from 'node:child_process';
import { accessSync, constants, lstatSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { homebrewBin, lookPathSync, errorText, writeAsync } from '@polyforge/kernel';
import type { cli } from '../../contract/index.ts';
import { candidateHarnesses, compareVersions, harnessFacts, isCandidateHarness, minimumAgyVersion, satisfiesRange,
  type AgyInstallInput, type AgyInstaller, type AgyInstallResult } from '@polyforge/contract';
import { conflictingWorkspace } from '@polyforge/workspace';
import { object as record } from '@polyforge/contract';
import type { Harness } from './store.ts';
import { claudeStepEnv } from '@polyforge/contract/host';
import { redactedDetail as redactedTail } from '@polyforge/kernel';
export { redactedTail };
import { messageOf, readCapped, runFile, StepFailure } from '@polyforge/kernel';
import { agyCommandEnv } from './runtime/proc/env.ts';

// Pi and Claude Code are ordinary user installs under the user prefix `$HOME/.local`: npm puts the package in
// `~/.local/lib/node_modules/<package>` and the command is `~/.local/bin/<pi|claude>` (the image's PATH includes
// it, so the pf daemon finds the same harness). They are the owner's tools on the owner's Node: the `node` and `npm`
// PATH finds, never the Node the Bundle brings (that one runs only Polyforge's own programs, by path), checked against
// the release's engines.node before npm runs; the host installs no Node itself; npm gets every setting
// on its command line (--prefix, --registry, a scratch userconfig and globalconfig) and no npmrc is ever written. Their configuration stays in the default `~/.pi/agent` and
// `~/.claude`. Settings → install/update checks and upgrades this one installation in place. Any other command at
// `~/.local/bin/<id>` (Claude's official installer links it to `~/.local/share/claude/versions/<v>`) belongs to
// whoever installed it: the workstation reports its version and never replaces it.
// Initialize and update both install the newest supported release npm has; there is no pinned install version.
// npm is the host's chosen registry (Settings → Harness → npm 源, kept in <state>/harness-registry.json): npmmirror by
// default, the official registry, or an https address of the owner's. npm installs the release's spec from the chosen
// registry and verifies what it downloads against that registry's own integrity.
const ids = candidateHarnesses;
const labels = Object.fromEntries(candidateHarnesses.map(id => [id, harnessFacts[id].displayName])) as Readonly<Record<Harness, string>>;
/**
 * The oldest supported release of each harness, within its major version (Pi 1.x, Claude Code 2.x): the adapters
 * are tested from Pi 1.4.0 on, and Claude Code 2.1.326 is the first that answers `get_context_usage`.
 */
export const minimumHarnessVersions: Readonly<Record<Harness, string>> = { pi: '1.4.0', claude: '2.1.326', antigravity: minimumAgyVersion };
export { minimumAgyVersion };
export type { AgyInstallInput, AgyInstallResult, AgyInstaller };
const antigravityId = 'antigravity' as const;
const agyCommand = 'agy' as const;
export type AntigravitySource = 'managed' | 'external';
export type AntigravityRow = {
  id: typeof antigravityId; command: typeof agyCommand;
  state: 'missing' | 'installing' | 'ready' | 'failed'; version?: string; source?: AntigravitySource;
  error?: string; detail?: string; updateStatus?: UpdateResult['updateStatus'] | 'updating'; startedAt?: number;
  progress?: { received: number; total?: number };
};
/** The registries Settings names; any other choice is an https address of the owner's. */
export const npmRegistries = { npmmirror: 'https://registry.npmmirror.com/', npmjs: 'https://registry.npmjs.org/' } as const;
const registryFile = 'harness-registry.json';
type RegistryChoice = { choice: 'npmmirror' | 'npmjs' | 'custom'; url: string };
const run = promisify(execFile);
const unavailable = (id: Harness) => `${labels[id]} 的命令没有报告受支持的版本。`;
const checkFailed = (id: Harness, from: string) => `无法从 npm 源 ${new URL(from).host} 查询 ${labels[id]} 的最新受支持版本` +
  `（不低于 ${minimumHarnessVersions[id]}），请检查主机网络或换一个 npm 源后重试。`;
const tooOld = (id: Harness, version: string) => `已安装的 ${labels[id]} ${version} 低于最低支持版本 ${minimumHarnessVersions[id]}。`;
const fixedPath = (platform: NodeJS.Platform) => `${platform === 'darwin' ? `${homebrewBin}:` : ''}/usr/local/bin:/usr/bin:/bin`;

/** The `node` and `npm` a harness runs on: what PATH finds, node's version, or why it does not answer. */
export type HarnessNode = { node?: string; version?: string; npm?: string; error?: string };

/** The PATH a harness child gets: the directory of PATH's node first, then the fixed system path. */
export function harnessPath(found: HarnessNode, platform = process.platform): string {
  return found.node ? `${dirname(found.node)}:${fixedPath(platform)}` : fixedPath(platform);
}

/** PATH's node and npm (as found, links not followed: an nvm link in ~/.local/bin stays that link) and node's version. */
export async function probeNode(env: NodeJS.ProcessEnv = process.env, timeoutMs = 10_000): Promise<HarnessNode> {
  const path = env.PATH ?? '';
  const node = lookPathSync('node', path) ?? undefined;
  const npm = lookPathSync('npm', path) ?? undefined;
  if (!node) return npm ? { npm } : {};
  const ran = await runFile(node, ['--version'], { timeoutMs, env: { PATH: fixedPath(process.platform), LC_ALL: 'C.UTF-8' } });
  const version = /^v(\d+\.\d+\.\d+)\s*$/.exec(ran.stdout)?.[1];
  return { node, ...(npm ? { npm } : {}),
    ...(version ? { version } : { error: `${node} --version 没有报告版本（${ran.code !== null ? `退出码 ${ran.code}` : ran.error ?? '没有退出'}）。` }) };
}

/** Why a harness that asks for Node `range` (its engines.node; none: any) cannot be installed on `found`; undefined when it can. */
export function nodeRefusal(label: string, range: string | undefined, found: HarnessNode): string | undefined {
  const wants = range ? `，${label} 要 Node.js ${range}` : '';
  if (!found.node) return `PATH 上没有 Node.js（node）${wants}。请装好后把 node 放到 PATH 上，例如把 node 和 npm 链接到 ~/.local/bin。`;
  if (!found.version) return found.error ?? `PATH 上的 ${found.node} 不能运行。`;
  if (range) {
    const ok = satisfiesRange(found.version, range);
    if (ok === undefined) return `读不懂 ${label} 要求的 Node.js 版本「${range}」，没有安装。`;
    if (!ok) return `PATH 上的 Node.js 是 ${found.version}（${found.node}）${wants}。请换一个满足要求的版本。`;
  }
  if (!found.npm) return `PATH 上有 Node.js ${found.version}，但没有 npm${wants ? `（${wants.slice(1)}）` : ''}。请装好 npm 后放到 PATH 上。`;
}

/** The engines.node of the package installed at `dir` (its package.json), if it names one. */
function installedEngines(dir: string): string | undefined {
  try {
    const engines = record(record(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')))?.engines);
    return typeof engines?.node === 'string' && engines.node.trim() ? engines.node.trim() : undefined;
  } catch { return; }
}
// A slow registry (a large native package over a slow link) gets ten minutes for the download and as much for npm.
const npmTimeoutMs = 600_000;
// Pi's first start compiles its bundle (Node's compile cache lives in a TMPDIR the check makes afresh): 4–6 s on a slow
// arm64 (QEMU), well under a second natively. The check allows 30 s.
const probeTimeoutMs = 30_000;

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

function registryChoice(url: string): RegistryChoice {
  return { choice: url === npmRegistries.npmmirror ? 'npmmirror' : url === npmRegistries.npmjs ? 'npmjs' : 'custom', url };
}

/**
 * Why an install or update failed: `error` is the one line Settings shows under 「安装失败」 / 「更新失败」, `detail` what its
 * 「复制详情」 copies — the step, its error and the redacted end of the tool's output. Both also go to the host's log.
 */
type Failure = { error: string; detail?: string };
const raise = ({ error, detail }: Failure) => new StepFailure('harness', error, detail);
const failureOf = (error: StepFailure): Failure => ({ error: error.message, ...(error.detail ? { detail: error.detail } : {}) });
function fail(error: string, detail?: string): never {
  throw raise({ error, detail });
}

/** A failed `npm install` (execFile's error): its exit, its own first error lines, and the end of what it printed. */
function npmFailure(error: unknown, spec: string, paths: readonly [string | undefined, string][]): Failure {
  if (error instanceof StepFailure) return failureOf(error);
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
  switch (id) {
    case 'pi': return piPackage;
    case 'antigravity': return undefined;
    case 'claude':
      // The workstation runtime is Linux/glibc or an Apple silicon Mac. Use the native package directly so
      // the wrapper's postinstall script is unnecessary; it declares no command, so
      // the service links ~/.local/bin/claude itself.
      if (['linux-x64', 'linux-arm64', 'darwin-arm64'].includes(`${process.platform}-${process.arch}`)) {
        return { name: `@anthropic-ai/claude-code-${process.platform}-${process.arch}`, binary: 'claude' };
      }
      return undefined;
    default: {
      const unhandled: never = id;
      void unhandled;
      return undefined;
    }
  }
}

/** The command link of a workstation (npm) installation, relative to ~/.local/bin. */
function linkTarget(pkg: Package): string {
  return join('..', 'lib', 'node_modules', pkg.name, pkg.binary);
}

function foreignInstall(id: string, path = `~/.local/bin/${id}`): string {
  return `${path} 不是主机安装的，请按原方式更新，或移走后由主机安装。`;
}

type HarnessExecutable = (id: Harness) => string | undefined;
/** `startedAt`: when an install or update in progress began (epoch ms), for the page's elapsed time. */
type Row = { id: Harness; state: 'missing' | 'installing' | 'ready' | 'failed'; version?: string; error?: string; detail?: string;
  updateStatus?: UpdateResult['updateStatus'] | 'updating'; startedAt?: number };
type UpdateResult = { updateStatus: 'up-to-date' | 'updated' | 'failed'; error?: string; detail?: string };
/** The harnesses' Node as Settings and 健康检查 show it: PATH's node and npm, and what each installed harness asks for. */
export type HarnessNodeView = HarnessNode & { requirements: { harness: Harness; range: string; ok?: boolean }[] };
/**
 * Installs `spec` (`<name>@<version>`) from `registry` globally under `prefix` (npm's `--global --prefix`), using
 * `scratch` for npm's cache and config, with PATH's `npm` on the harness PATH.
 */
type Installer = (target: { spec: string; registry: string; npm: string; path: string }, prefix: string,
  scratch: string, signal: AbortSignal) => Promise<void>;
/** A release on the chosen registry: its version and the Node it asks for (engines.node). */
type Release = { version: string; engines?: string };

const releaseMajor: Partial<Readonly<Record<Harness, string>>> = { pi: '1', claude: '2' };

/** A stable release of the harness's own major version (Pi 1.x, Claude Code 2.x); unknown ids are refused. */
function releaseVersion(id: Harness, version: unknown): version is string {
  const major = releaseMajor[id];
  if (!major || typeof version !== 'string') return false;
  return new RegExp(`^${major}\\.(0|[1-9]\\d{0,3})\\.(0|[1-9]\\d{0,3})$`).test(version);
}

function supportedVersion(id: Harness, version: unknown): version is string {
  return releaseVersion(id, version) && compareVersions(version, minimumHarnessVersions[id]) >= 0;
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
  const body = await readCapped(response.body, 8 * 1024 * 1024);
  if (!body) return;
  const metadata = record(JSON.parse(body.toString('utf8')));
  const versions = record(metadata?.versions);
  return metadata?.name === pkg.name && versions ? { versions, latest: record(metadata['dist-tags'])?.latest } : undefined;
}

/** The newest supported release on `registry`; undefined when the registry cannot tell. */
async function latestRelease(id: Harness, pkg: Package, registry: string, signal: AbortSignal, request: typeof fetch): Promise<Release | undefined> {
  const metadata = await packument(pkg, registry, signal, request);
  if (!metadata) return;
  const { versions, latest } = metadata;
  const version = supportedVersion(id, latest) && Object.hasOwn(versions, latest) ? latest
    : Object.keys(versions).filter(candidate => supportedVersion(id, candidate)).sort(compareVersions).at(-1);
  if (!version) return;
  const engines = record(record(versions[version])?.engines)?.node;
  return { version, ...(typeof engines === 'string' && engines.trim() ? { engines: engines.trim() } : {}) };
}

function executableFile(candidate: string): string | undefined {
  try {
    const bin = realpathSync(candidate);
    if (!statSync(bin).isFile()) return;
    accessSync(bin, constants.X_OK);
    return bin;
  } catch { return; }
}

/** PF_STATION_PI / PF_STATION_CLAUDE name a harness the workstation does not manage (tests, development). */
const overrideEnv: Readonly<Record<Harness, string>> = { pi: 'PF_STATION_PI', claude: 'PF_STATION_CLAUDE', antigravity: 'PF_STATION_AGY' };
function overrideOf(id: Harness): string | undefined {
  const name = overrideEnv[id];
  return name ? process.env[name]?.trim() || undefined : undefined;
}

function overrideExecutable(override: string): string | undefined {
  const found = lookPathSync(override.includes('/') ? resolve(override) : override, process.env.PATH ?? '');
  return found === null ? undefined : executableFile(found);
}

/** The PATH a harness child runs with: PATH's node directory first (its `#!/usr/bin/env node`), then the system's. */
function toolPath(env: NodeJS.ProcessEnv = process.env): string {
  return harnessPath({ node: lookPathSync('node', env.PATH ?? '') ?? undefined });
}

async function installWithNpm({ spec, registry, npm, path }: { spec: string; registry: string; npm: string; path: string },
  prefix: string, scratch: string, signal: AbortSignal) {
  await run(npm, ['install', '--global', '--prefix', prefix, '--cache', join(scratch, 'cache'),
    `--registry=${registry}`, `--userconfig=${join(scratch, 'user.npmrc')}`,
    `--globalconfig=${join(scratch, 'global.npmrc')}`,
    '--ignore-scripts', '--no-audit', '--no-fund', '--no-update-notifier', '--omit=dev', '--fetch-retries=1', spec], {
    cwd: scratch, env: cleanEnv(scratch, path), signal, timeout: npmTimeoutMs, killSignal: 'SIGKILL', maxBuffer: 128 * 1024,
  });
}

function cleanEnv(home: string, path = toolPath()): NodeJS.ProcessEnv {
  return { PATH: path, HOME: home, TMPDIR: home, LC_ALL: 'C.UTF-8', PI_OFFLINE: '1', PI_TELEMETRY: '0',
    DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
}

function versionArgs(id: Harness): readonly string[] {
  switch (id) {
    case 'pi': return ['--offline', '--version'];
    case 'claude': return ['--version'];
    case 'antigravity': return ['--version'];
    default: {
      const unhandled: never = id;
      throw new Error(`Unsupported harness: ${String(unhandled)}`);
    }
  }
}
type VersionReply = { stdout: string } | { error: unknown };

async function versionReply(id: Harness, bin: string, home: string, signal?: AbortSignal, timeoutMs = probeTimeoutMs,
  path = toolPath()): Promise<VersionReply> {
  try {
    return { stdout: (await run(bin, versionArgs(id), {
      cwd: '/', env: cleanEnv(home, path), signal, timeout: timeoutMs, maxBuffer: 4096, killSignal: 'SIGKILL',
    })).stdout };
  } catch (error) { return { error }; }
}

async function agyVersionReply(bin: string, home: string, signal?: AbortSignal, timeoutMs = probeTimeoutMs,
  path = toolPath()): Promise<VersionReply> {
  try {
    return { stdout: (await run(bin, ['--version'], {
      cwd: '/', env: agyCommandEnv(cleanEnv(home, path)), signal, timeout: timeoutMs, maxBuffer: 4096, killSignal: 'SIGKILL',
    })).stdout };
  } catch (error) { return { error }; }
}

function replyAgyVersion(reply: VersionReply): string | undefined {
  const text = 'stdout' in reply ? reply.stdout.trim() : '';
  return /^(?:agy\s+)?(\d+\.\d+\.\d+)(?=\s|$)/m.exec(text)?.[1];
}

function supportedAgyVersion(version: unknown): version is string {
  return typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version) &&
    compareVersions(version, minimumAgyVersion) >= 0;
}

const agyTooOld = (version: string) => `已安装的 Antigravity ${version} 低于最低支持版本 ${minimumAgyVersion}。`;
const agyUnreported = 'Antigravity 的命令没有报告受支持的版本。';

function replyVersion(id: Harness, reply: VersionReply): string | undefined {
  const text = 'stdout' in reply ? reply.stdout.trim() : '';
  let version: string | undefined;
  switch (id) {
    case 'pi': version = /^(\d+\.\d+\.\d+)$/.exec(text)?.[1]; break;
    case 'claude': version = /^(\d+\.\d+\.\d+)(?: \(Claude Code\))?$/.exec(text)?.[1]; break;
    case 'antigravity': version = /^(?:agy\s+)?(\d+\.\d+\.\d+)/.exec(text)?.[1]; break;
    default: return undefined;
  }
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
export function savedRegistry(state?: string): string {
  if (!state) return npmRegistries.npmmirror;
  try {
    return registryUrl(record(JSON.parse(readFileSync(join(state, registryFile), 'utf8')))?.registry) ?? npmRegistries.npmmirror;
  } catch { return npmRegistries.npmmirror; }
}

/** Replaces harness-registry.json (0600, a new file renamed into place). */
async function saveRegistry(state: string, url: string): Promise<void> {
  await writeAsync(join(state, registryFile), Buffer.from(`${JSON.stringify({ registry: url })}\n`), 0o600);
}

// The per-Cell harness facts. This file is the one harness inventory. The station's `/status?harnesses=1` is answered by whoever assembles it
// (E6/F1) with `statuses(cell)`; `cells.<cell>.harnesses` keeps its JSON shape, cli.HarnessStatus, unchanged. The
// facts say what a Cell's steps will run on: whether each binary resolves on PATH, claude's version against the one
// minimum (minimumHarnessVersions.claude), whether the credential variables
// are SET, the harness dirs' existence, and the operator's ~/.claude/settings.json facts (its env block keys, its
// permission rule counts) with their warnings. Values are read in memory only and never reported — set/unset,
// present/absent and counts; no login is attempted, no model is called.

/**
 * One Cell's current harness settings, read anew by every `statuses` call (a reloaded claude_bin is what the next
 * call reports and probes): `piBin` / `claudeBin` the configured commands ('' = `pi` / `claude` on PATH);
 * `harnessRoot` the Cell's harness root (step-agent, step-agent-sessions); `profile` '' for the default Cell.
 */
export type HarnessCell = {
  piBin: string; claudeBin: string; harnessRoot: string; profile: string;
};

/** Go: settingsEnvKeys — the settings.json env block keys reported as set/unset (never a value). */
const settingsEnvKeys = ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CONFIG_DIR', 'BASH_DEFAULT_TIMEOUT_MS', 'BASH_MAX_TIMEOUT_MS'] as const;
/** Go: settingsTokenPrefix — the OAuth setup-token prefix Claude Code mints (`claude setup-token`). */
const settingsTokenPrefix = 'sk-ant-oat01-';
const claudeVersionTimeoutMs = 10_000;
type ClaudeVersion = { version: string; error: string };

/**
 * Go: claudeVersionAtLeast — whether the dotted numeric version `v` is at least `min`, the shorter padded with
 * zeros; an unparsable one is false (compareVersions, @polyforge/contract, reads a pre-release instead). It alone judges
 * a claude fact's `verified`.
 */
export function claudeVersionAtLeast(v: string, min: string): boolean {
  const a = parseDotted(v);
  const b = parseDotted(min);
  if (!a || !b) return false;
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return true;
}

/** Go: parseDotted — "1.2.3" as its numbers, each as strconv.Atoi reads it (an optional sign, digits) and not negative. */
function parseDotted(v: string): number[] | undefined {
  const out: number[] = [];
  for (const part of v.split('.')) {
    if (!/^[+-]?\d+$/.test(part)) return;
    const n = Number(part);
    if (n < 0 || !Number.isSafeInteger(n)) return;
    out.push(n);
  }
  return out;
}

const setOrUnset = (v: string | undefined) => v ? 'set' : 'unset';

/** Go: filePresence — "present" / "absent" for one path's existence (a credential file stat'ed, never read). */
function filePresence(path: string): 'present' | 'absent' {
  try {
    statSync(path);
    return 'present';
  } catch { return 'absent'; }
}

/** A harness dir's path (omitted when '') and whether it is a directory. */
function dirFact(path: string): cli.HarnessDir {
  let exists = false;
  try { exists = path !== '' && statSync(path).isDirectory(); } catch { /* missing */ }
  return path ? { path, exists } : { exists };
}

/**
 * The settings' permission rule counts ({deny, ask}) and whether sandbox.enabled is true; a key of another shape
 * counts as absent. No counts when the file is unreadable or no JSON object (the spawner's own read judges the
 * file's usability).
 */
async function claudeSettingsRules(path: string): Promise<{ rules?: Record<string, number>; sandbox: boolean }> {
  let doc: unknown;
  try { doc = JSON.parse(await readFile(path, 'utf8')); } catch { return { sandbox: false }; }
  if (doc !== null && (typeof doc !== 'object' || Array.isArray(doc))) return { sandbox: false };
  const permissions = record(record(doc)?.permissions);
  const count = (rules: unknown) => Array.isArray(rules) ? rules.length : 0;
  return { rules: { deny: count(permissions?.deny), ask: count(permissions?.ask) },
    sandbox: record(record(doc)?.sandbox)?.enabled === true };
}

/**
 * Go: claudeConfigFacts — the claude entry's harness dirs and the facts of the operator's <ccDir>/settings.json, its
 * env block read in memory through readClaudeSettingsEnv, the claude spawner's own read; never a value. Absent: no
 * facts, no warning. Unusable: no facts, the spawner's refusal as the warning. The warnings name what in the
 * operator's settings shapes a claude step against the adapter: the env block applies over the step's process env, so
 * a key of the adapter's own switches (claudeStepEnv) with another value overrides it; CLAUDE_CONFIG_DIR there moves
 * the native sessions away from the dir the locators read; sandbox.enabled runs the steps' Bash sandboxed. The
 * permission rule counts are facts: under dontAsk a deny or ask rule refuses the step's matching tool call.
 */
async function claudeConfigFacts(root: string, ccDir: string, cl: cli.HarnessStatus): Promise<void> {
  const { readClaudeSettingsEnv } = await import('./runtime/spawn/claudespawn.ts');
  cl.harness_dirs = {
    step_agent: dirFact(join(root, 'step-agent')),
    step_agent_sessions: dirFact(join(root, 'step-agent-sessions')),
    claude_config: dirFact(ccDir),
  };
  let read: Record<string, string> | null;
  try {
    read = await readClaudeSettingsEnv(ccDir);
  } catch (error) {
    cl.settings_warning = `${errorText(error)} — claude steps are refused until it is fixed`;
    return;
  }
  if (!read) return;
  const env = read;
  const value = (name: string) => Object.hasOwn(env, name) ? env[name] : '';
  cl.settings_env = Object.fromEntries(settingsEnvKeys.map(name => [name, setOrUnset(value(name))]));
  const settings = join(ccDir, 'settings.json');
  const warns: string[] = [];
  if (value('ANTHROPIC_AUTH_TOKEN').startsWith(settingsTokenPrefix) && value('ANTHROPIC_BASE_URL') !== '') {
    warns.push('OAuth token (sk-ant-oat01-, a `claude setup-token` mint) paired with a gateway BASE_URL — that combination ' +
      'is rejected by Claude Code: use either the official API with no BASE_URL, or a gateway token; this is the doctor\'s ' +
      'pairing clause');
  }
  if (value('CLAUDE_CONFIG_DIR') !== '') {
    warns.push(`the env block of ${settings} sets CLAUDE_CONFIG_DIR: remove it — claude steps run on ${ccDir} and the ` +
      'daemon reads their sessions there, while the env block value would move them');
  }
  const overrides = Object.entries(claudeStepEnv()).filter(([name, want]) => Object.hasOwn(env, name) && env[name] !== want)
    .map(([name]) => name);
  if (overrides.length) {
    warns.push(`the env block of ${settings} sets ${overrides.join(', ')} to another value than the claude adapter's: the ` +
      'env block wins over the step\'s environment, so claude steps lose that switch — remove the key or give it the ' +
      'adapter\'s value');
  }
  const { rules, sandbox } = await claudeSettingsRules(settings);
  if (rules) cl.settings_permissions = rules;
  if (sandbox) {
    warns.push(`${settings} turns sandbox.enabled on: claude steps' Bash then runs in Claude Code's sandbox too, which may ` +
      'refuse a step\'s writes or network');
  }
  if (warns.length) cl.settings_warning = warns.join('; ');
}

/** Go's exec error text for a failed `--version`: `exit status N`, `signal: killed`, else the error's message. */
function execErrorText(error: unknown): string {
  const failed = error as { code?: unknown; signal?: unknown };
  if (typeof failed.code === 'number') return `exit status ${failed.code}`;
  if (typeof failed.signal === 'string') return `signal: ${failed.signal === 'SIGKILL' ? 'killed' : failed.signal}`;
  return messageOf(error);
}

/** Go: claudeVersion's report — the first field of what `claude --version` printed, or why it failed. */
function claudeVersionOf(reply: VersionReply): ClaudeVersion {
  if ('error' in reply) return { version: '', error: `claude --version: ${execErrorText(reply.error)}` };
  return { version: reply.stdout.trim().split(/\s+/)[0] ?? '', error: '' };
}

/** Go's omitempty: an optional field left '' or false is not set. */
function omitEmpty(status: cli.HarnessStatus): cli.HarnessStatus {
  return Object.fromEntries(Object.entries(status).filter(([key, value]) =>
    key === 'bin' || key === 'found' || (value !== '' && value !== false && value !== undefined))) as cli.HarnessStatus;
}

/**
 * `state`: where the chosen npm registry is kept (harness-registry.json); without one the choice lives in memory.
 * `env`: where PATH's node and npm are looked up (the station's). `homebrew`: where Homebrew links commands.
 */
export function createHarnesses({ workspace, state }: { workspace: string; state?: string },
  install: Installer = installWithNpm, request: typeof fetch = fetch, home = homedir(),
  { probeTimeout = probeTimeoutMs, env = process.env, registeredWorkspaces, agyInstaller, homebrew = homebrewBin }: {
    probeTimeout?: number; env?: NodeJS.ProcessEnv; registeredWorkspaces?: () => readonly string[];
    agyInstaller?: AgyInstaller; homebrew?: string } = {}) {
  const prefix = join(home, '.local');
  const jobs = new Map<Harness, { pending: Promise<void>; previousVersion?: string; startedAt: number }>();
  type AgyJob = { pending: Promise<void>; previousVersion?: string; startedAt: number };
  let agyJob: AgyJob | undefined;
  let agyFailure: Failure | undefined;
  let agyUpdate: UpdateResult | undefined;
  let agyProgress: { received: number; total?: number } | undefined;
  let registry = savedRegistry(state);
  // The version probes in flight and their answers, by the binary's identity: a probe started is shared by every
  // caller while it runs, and a `keep`n answer is also answered to later callers (an unchanged binary is never probed
  // twice, a replaced one is probed anew).
  const probes = new Map<string, Promise<unknown>>();

  function probe<T>(key: string, run: () => Promise<T>, keep = false): Promise<T> {
    let pending = probes.get(key) as Promise<T> | undefined;
    if (!pending) {
      pending = run();
      probes.set(key, pending);
      if (!keep) void pending.finally(() => {
        if (probes.get(key) === pending) probes.delete(key);
      });
    }
    return pending;
  }
  const failures = new Map<Harness, Failure>();
  const updates = new Map<Harness, UpdateResult>();
  const abort = new AbortController();
  const settled = new Set<() => void>();
  const command = (id: Harness) => join(prefix, 'bin', id);
  // Session tools write inside registered workspaces; the harness they run must live outside them.
  const workspaceRoots = () => registeredWorkspaces ? registeredWorkspaces() : [workspace];
  const conflictOf = (path: string) => conflictingWorkspace(path, workspaceRoots());
  const separate = () => isAbsolute(home) && !conflictOf(prefix);

  const executable: HarnessExecutable = id => {
    if (!isCandidateHarness(id)) return undefined;
    const override = overrideOf(id);
    if (override) return overrideExecutable(override);
    if (id === antigravityId) return agyExecutable();
    const bin = executableFile(command(id)) ?? homebrewClaude(id);
    return bin && separate() && !conflictOf(bin) ? bin : undefined;
  };
  /** On a Mac, the Claude Code Homebrew or its npm installed, when nothing is at ~/.local/bin/claude. */
  function homebrewClaude(id: Harness): string | undefined {
    if (process.platform !== 'darwin' || id !== 'claude' || lstatSync(command(id), { throwIfNoEntry: false })) return undefined;
    return executableFile(join(homebrew, id));
  }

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
    // The probe needs neither account state nor access to the real HOME.
    return probe(`${id}:${revision(id) ?? bin}`,
      () => versionReply(id, bin, '/dev/null', abort.signal, probeTimeout, toolPath(env)).then(reply => replyVersion(id, reply)));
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

  /**
   * Whether the harness's command answers a supported release (at least minimumHarnessVersions[id]): the snapshot's
   * `ready`, by the same probe, which one executable revision shares while it runs. Never rejects.
   */
  async function ready(id: Harness): Promise<boolean> {
    if (id === antigravityId) {
      const bin = agyExecutable();
      return !!bin && supportedAgyVersion(await agyVersionOf(bin));
    }
    const bin = executable(id);
    return !!bin && supportedVersion(id, await inspect(id, bin));
  }

  async function status(id: Harness): Promise<Row> {
    if (id === antigravityId) return agyStatus() as unknown as Row;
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
   * Installs `release` of the chosen registry `from` step by step: npm, the link, the version check. A failed step
   * throws a StepFailure that says which one and why.
   */
  async function installVersion(id: Harness, pkg: Package, release: Release, from: string, signal: AbortSignal = abort.signal) {
    let scratch: string | undefined;
    const { version } = release;
    const spec = `${pkg.name}@${version}`;
    const paths = (): [string | undefined, string][] => [[scratch, '<临时目录>'], [home, '~']];
    try {
      const conflict = isAbsolute(home) ? conflictOf(prefix) : undefined;
      if (!isAbsolute(home) || conflict) fail(`${labels[id]} 的安装目录 ~/.local 必须在工作空间${conflict ? ` ${conflict} ` : ''}之外。`);
      await mkdir(join(prefix, 'bin'), { recursive: true, mode: 0o755 })
        .catch(error => fail(`无法创建 ~/.local/bin：${redactedTail(messageOf(error), paths())}`));
      const node = await probeNode(env, probeTimeout);
      const refused = nodeRefusal(labels[id], release.engines, node);
      if (refused) fail(refused);
      scratch = await mkdtemp(join(tmpdir(), 'pf-harness-')).catch(error => fail(`无法创建临时目录：${messageOf(error)}`));
      await install({ spec, registry: from, npm: node.npm!, path: harnessPath(node) }, prefix, scratch, signal)
        .catch(error => { throw raise(npmFailure(error, spec, paths())); });
      signal.throwIfAborted();
      try { link(id, pkg); } catch (error) { fail(`无法创建 ~/.local/bin/${id} 链接：${redactedTail(messageOf(error), paths())}`); }
      const bin = executable(id);
      if (!bin) fail(`装好后 ~/.local/bin/${id} 不是可执行文件。`, `步骤：查找命令\n链接：~/.local/bin/${id} -> ${linkTarget(pkg)}`);
      const reply = await versionReply(id, bin, scratch, signal, probeTimeout, harnessPath(node));
      if (replyVersion(id, reply) !== version) throw raise(probeFailure(id, version, reply, paths(), probeTimeout));
    } finally {
      if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** The failure of an install or update for Settings, also written to the host's log. */
  function jobFailure(label: string, action: '安装' | '更新', error: unknown): Failure {
    const failure = error instanceof StepFailure ? failureOf(error)
      : { error: `${action}时出错：${redactedTail(messageOf(error), [[home, '~']])}` };
    console.error(`[harnesses] ${label} ${action}失败：${failure.error}${failure.detail ? `\n${failure.detail}` : ''}`);
    return failure;
  }
  function failed(id: Harness, action: '安装' | '更新', error: unknown): Failure {
    return jobFailure(labels[id], action, error);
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
    if (overrideOf(id)) return `This harness is set by ${overrideEnv[id]}; manage it outside the workstation.`;
    if (foreign(id)) return foreignInstall(id);
    if (homebrewClaude(id)) return foreignInstall(id, join(homebrew, id));
  }

  // Antigravity: id antigravity, command agy, managed under ~/.local/share/pf-antigravity.
  const agyCommandPath = () => join(prefix, 'bin', agyCommand);
  function agySource(): AntigravitySource | undefined {
    const override = overrideOf(antigravityId);
    if (override) return overrideExecutable(override) ? 'external' : undefined;
    const target = agyCommandPath();
    if (agyInstaller?.owns(target)) return 'managed';
    if (lstatSync(target, { throwIfNoEntry: false }) || lookPathSync(agyCommand, env.PATH ?? '') !== null) return 'external';
    return undefined;
  }
  function agyExecutable(): string | undefined {
    const override = overrideOf(antigravityId);
    if (override) return overrideExecutable(override);
    const target = agyCommandPath();
    const direct = executableFile(target);
    if (direct && separate() && !conflictOf(direct)) return direct;
    if (lstatSync(target, { throwIfNoEntry: false })) return undefined;
    const found = lookPathSync(agyCommand, env.PATH ?? '');
    if (found === null) return undefined;
    const bin = executableFile(found);
    return bin && separate() && !conflictOf(bin) ? bin : undefined;
  }
  function agyRevision(bin: string): string | undefined {
    try {
      const info = statSync(bin, { bigint: true });
      return `${bin}\0${info.ino}\0${info.mtimeNs}\0${info.ctimeNs}`;
    } catch { return; }
  }
  function agyVersionOf(bin: string) {
    return probe(`${antigravityId}:${agyRevision(bin) ?? bin}`,
      () => agyVersionReply(bin, '/dev/null', abort.signal, probeTimeout, toolPath(env)).then(replyAgyVersion));
  }
  function agyForeign(): string | undefined {
    if (overrideOf(antigravityId)) return `This harness is set by ${overrideEnv[antigravityId]}; manage it outside the workstation.`;
    const target = agyCommandPath();
    if (agyInstaller?.owns(target)) return undefined;
    if (lstatSync(target, { throwIfNoEntry: false })) return foreignInstall(agyCommand);
    const found = lookPathSync(agyCommand, env.PATH ?? '');
    return found === null ? undefined : `PATH 上的 ${agyCommand}（${found.replace(home, '~')}）不是主机安装的，请按原方式更新。`;
  }
  async function agyDetected(): Promise<AntigravityRow> {
    const bin = agyExecutable();
    const version = bin ? await agyVersionOf(bin) : undefined;
    const source = agySource();
    if (supportedAgyVersion(version)) {
      return { id: antigravityId, command: agyCommand, state: 'ready', version, ...(source ? { source } : {}) };
    }
    const present = Boolean(bin) || Boolean(lstatSync(agyCommandPath(), { throwIfNoEntry: false })) ||
      lookPathSync(agyCommand, env.PATH ?? '') !== null;
    const failure = agyFailure ?? (version ? { error: agyTooOld(version) } : present ? { error: agyUnreported } : undefined);
    return failure ? { id: antigravityId, command: agyCommand, state: 'failed', ...(source ? { source } : {}), ...failure }
      : { id: antigravityId, command: agyCommand, state: 'missing', ...(source ? { source } : {}) };
  }
  function agyInstalling(): AntigravityRow | undefined {
    if (!agyJob) return;
    return { id: antigravityId, command: agyCommand, state: 'installing', ...(agyJob.previousVersion
      ? { version: agyJob.previousVersion, updateStatus: 'updating' as const } : {}),
      ...(agyProgress ? { progress: agyProgress } : {}), startedAt: agyJob.startedAt };
  }
  async function agyStatus(): Promise<AntigravityRow> {
    const active = agyInstalling();
    if (active) return active;
    const row = await agyDetected();
    return agyInstalling() ?? { ...row, ...(agyUpdate ?? {}) };
  }
  function agyInstallInput(signal: AbortSignal, currentVersion?: string): AgyInstallInput {
    return { home, workspace, signal, ...(currentVersion ? { currentVersion } : {}),
      ...(registeredWorkspaces ? { registeredWorkspaces } : {}),
      progress: (received, total) => { agyProgress = { received, ...(total !== undefined ? { total } : {}) }; } };
  }
  async function performAgyInstall(installer: AgyInstaller) {
    agyProgress = undefined;
    await installer.install(agyInstallInput(abort.signal)).catch(error => {
      agyFailure = jobFailure('Antigravity', '安装', error);
    });
  }
  async function performAgyUpdate(installer: AgyInstaller, previousVersion: string) {
    agyProgress = undefined;
    try {
      const result = await installer.install(agyInstallInput(abort.signal, previousVersion));
      agyUpdate = { updateStatus: result.changed ? 'updated' : 'up-to-date' };
    } catch (error) {
      agyUpdate = { updateStatus: 'failed', ...jobFailure('Antigravity', '更新', error) };
    }
  }
  function failAgyUpdate(failure: string | Failure) {
    agyUpdate = { updateStatus: 'failed', ...(typeof failure === 'string' ? { error: failure } : failure) };
  }
  function startAgyJob(task: Promise<void>, previousVersion?: string) {
    agyJob = { pending: task.finally(() => {
      agyJob = undefined;
      for (const listener of settled) listener();
    }), ...(previousVersion ? { previousVersion } : {}), startedAt: Date.now() };
  }
  async function agyInitialize(authorize: () => void): Promise<void> {
    if (agyJob) return;
    const current = await agyDetected();
    authorize();
    if (current.state === 'ready' || agyJob) return;
    const refused = agyForeign();
    if (refused) { agyFailure = { error: refused }; return; }
    if (!agyInstaller) { agyFailure = { error: 'Antigravity 的安装执行器未配置。' }; return; }
    agyFailure = undefined;
    agyUpdate = undefined;
    startAgyJob(performAgyInstall(agyInstaller));
  }
  async function agyUpdateRun(authorize: () => void): Promise<void> {
    if (agyJob) return;
    const current = await agyDetected();
    authorize();
    if (agyJob) return;
    const refused = agyForeign();
    if (refused) return failAgyUpdate(refused);
    if (!agyInstaller) return failAgyUpdate('Antigravity 的安装执行器未配置。');
    if (current.state !== 'ready' || !current.version) return failAgyUpdate('请先装好 Antigravity 再更新。');
    startAgyJob(performAgyUpdate(agyInstaller, current.version), current.version);
  }

  /** The newest supported release on npm, which both the first install and an update take; undefined when npm cannot tell. */
  function newestRelease(id: Harness, pkg: Package, from: string, signal: AbortSignal = abort.signal) {
    return latestRelease(id, pkg, from, signal, request).catch(() => undefined);
  }

  async function performInstall(id: Harness) {
    const pkg = packageFor(id);
    if (!pkg) {
      failures.set(id, { error: `此平台不支持安装 ${labels[id]}。` });
      return;
    }
    // Without a Node on PATH npm cannot run at all: say so before asking the registry.
    const absent = nodeRefusal(labels[id], undefined, await probeNode(env, probeTimeout));
    if (absent) {
      failures.set(id, { error: absent });
      return;
    }
    // No fallback: without an answer from the chosen registry nothing is installed.
    const from = registry;
    const release = await newestRelease(id, pkg, from);
    if (!release) {
      failures.set(id, { error: checkFailed(id, from) });
      return;
    }
    await installVersion(id, pkg, release, from).catch(error => { failures.set(id, failed(id, '安装', error)); });
  }

  function startJob(id: Harness, task: Promise<void>, previousVersion?: string) {
    jobs.set(id, { pending: task.finally(() => {
      jobs.delete(id);
      for (const listener of settled) listener();
    }), previousVersion, startedAt: Date.now() });
  }

  async function initialize(id: Harness, authorize: () => void): Promise<void> {
    if (id === antigravityId) return agyInitialize(authorize);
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

  async function performUpdate(id: Harness, pkg: Package, previousVersion: string) {
    const absent = nodeRefusal(labels[id], undefined, await probeNode(env, probeTimeout));
    if (absent) return failUpdate(id, absent);
    const from = registry;
    const release = await newestRelease(id, pkg, from);
    if (!release) return failUpdate(id, checkFailed(id, from));
    if (compareVersions(release.version, previousVersion) <= 0) {
      updates.set(id, { updateStatus: 'up-to-date' });
      return;
    }
    try {
      await installVersion(id, pkg, release, from);
      updates.set(id, { updateStatus: 'updated' });
    } catch (error) {
      failUpdate(id, failed(id, '更新', error));
    }
  }

  async function update(id: Harness, authorize: () => void): Promise<void> {
    if (id === antigravityId) return agyUpdateRun(authorize);
    if (jobs.has(id)) return;
    const current = await detected(id);
    authorize();
    if (jobs.has(id)) return;
    const refused = unmanaged(id);
    if (refused) return failUpdate(id, refused);
    const pkg = packageFor(id);
    if (!pkg) return failUpdate(id, `此平台不支持更新 ${labels[id]}。`);
    if (current.state !== 'ready' || !current.version) return failUpdate(id, `请先装好 ${labels[id]} 再更新。`);
    startJob(id, performUpdate(id, pkg, current.version), current.version);
  }

  /** PATH's node and npm, and what each installed harness asks for (its package.json engines.node). */
  async function nodeView(): Promise<HarnessNodeView> {
    const found = await probeNode(env, probeTimeout);
    const requirements = ids.flatMap(id => {
      const pkg = packageFor(id);
      const range = pkg && !foreign(id) && executable(id) ? installedEngines(join(prefix, 'lib', 'node_modules', pkg.name)) : undefined;
      if (!range) return [];
      const ok = found.version ? satisfiesRange(found.version, range) : false;
      return [{ harness: id, range, ...(ok === undefined ? {} : { ok }) }];
    });
    return { ...found, requirements };
  }

  async function snapshot() {
    return { harnesses: await Promise.all(ids.map(status)), registry: registryChoice(registry), node: await nodeView() };
  }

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

  /**
   * Go: claudeVersion — `<path> --version` (10 s), probed as the snapshot probes: in a clean environment, HOME
   * /dev/null, no account state. Its answer is kept per binary (the path + inode + mtime + ctime): an unchanged
   * binary is never probed twice, a replaced one is probed anew.
   */
  async function claudeVersion(path: string): Promise<ClaudeVersion> {
    let info;
    try { info = await stat(path, { bigint: true }); } catch (error) { return { version: '', error: messageOf(error) }; }
    return probe(`claude\0${path}\0${info.ino}\0${info.mtimeNs}\0${info.ctimeNs}`,
      () => versionReply('claude', path, '/dev/null', abort.signal, claudeVersionTimeoutMs, toolPath(env)).then(claudeVersionOf), true);
  }

  /**
   * Go: harnessStatuses — the harness facts `/status?harnesses=1` answers for one Cell (cli.HarnessStatus, the Go
   * wire shape; an empty optional field is left unset, as Go's omitempty drops it). pi: its binary on PATH, its
   * config root and its step-agent auth.json as set/unset (stat'ed, never read). claude:
   * the credential variables of this process as set/unset, the harness dirs, the operator's ~/.claude facts — every
   * Cell's claude steps run on it, its OAuth login (.credentials.json) stat'ed, never read — and, when its binary
   * resolves, its version against minimumHarnessVersions.claude.
   */
  async function statuses(cell: HarnessCell): Promise<{ pi: cli.HarnessStatus; claude: cli.HarnessStatus; antigravity: cli.HarnessStatus }> {
    const pi: cli.HarnessStatus = { bin: cell.piBin || 'pi', found: false };
    const piPath = lookPathSync(pi.bin, process.env.PATH ?? '');
    if (piPath !== null) Object.assign(pi, { found: true, path: piPath });
    pi.config_root = join(cell.harnessRoot, 'step-agent');
    pi.credential = filePresence(join(cell.harnessRoot, 'step-agent', 'auth.json')) === 'present' ? 'set' : 'unset';
    const cl: cli.HarnessStatus = {
      bin: cell.claudeBin || 'claude', found: false,
      auth_token_env: setOrUnset(process.env.ANTHROPIC_AUTH_TOKEN),
      api_key_env: setOrUnset(process.env.ANTHROPIC_API_KEY),
      base_url_env: setOrUnset(process.env.ANTHROPIC_BASE_URL),
      background_tasks: 'on for steps (the step waits for them), disabled for tasks (CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1)',
    };
    // Only the status report needs the step runtime, which itself imports the session entry point.
    const { claudeConfigDir } = await import('./runtime/spawn/stepagentdir.ts');
    const ccDir = claudeConfigDir();
    await claudeConfigFacts(cell.harnessRoot, ccDir, cl);
    cl.config_root = ccDir;
    cl.credentials_file = ccDir === '' ? 'absent' : filePresence(join(ccDir, '.credentials.json')); // never a cwd-relative stat
    const claudePath = lookPathSync(cl.bin, process.env.PATH ?? '');
    if (claudePath !== null) {
      const { version, error } = await claudeVersion(claudePath);
      const minimum = minimumHarnessVersions.claude;
      Object.assign(cl, { found: true, path: claudePath, version, version_error: error, min_version: minimum,
        verified: claudeVersionAtLeast(version, minimum) });
    }
    const agy: cli.HarnessStatus = { bin: agyCommand, found: false };
    const agyPath = executable(antigravityId);
    if (agyPath) {
      const version = await agyVersionOf(agyPath);
      const supported = supportedAgyVersion(version);
      const versionError = supported ? undefined : version ? agyTooOld(version) : agyUnreported;
      Object.assign(agy, { found: true, path: agyPath, ...(version ? { version } : {}), min_version: minimumAgyVersion,
        verified: supported, ...(versionError ? { version_error: versionError } : {}) });
    }
    return { pi: omitEmpty(pi), claude: omitEmpty(cl), antigravity: omitEmpty(agy) };
  }

  async function close() {
    abort.abort();
    const pendingJobs = [...jobs.values()].map(job => job.pending);
    await Promise.allSettled([...pendingJobs, ...(agyJob ? [agyJob.pending] : []), ...probes.values()]);
  }
  /** `listener` runs when an install or update has ended, whatever its outcome. */
  const onSettled = (listener: () => void) => { settled.add(listener); };
  const antigravity = {
    id: antigravityId, command: agyCommand, executable: agyExecutable, status: agyStatus,
    initialize: agyInitialize, update: agyUpdateRun, get busy() { return agyJob !== undefined; },
  };
  return { executable, revision, ready, initialize, update, snapshot, setRegistry, statuses, close, onSettled, nodeView,
    antigravity, get busy() { return jobs.size > 0 || agyJob !== undefined; } };
}
