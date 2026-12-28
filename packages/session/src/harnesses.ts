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

// Pi and Claude Code are ordinary npm installs under `$HOME/.local` (on the image's PATH, so the pf daemon finds the
// same harness). They are the owner's tools on the owner's Node, the `node` and `npm` PATH finds: never the Node the
// Bundle brings, and the host installs none itself. npm gets every setting on its command line and no npmrc is ever
// written. Settings → install/update upgrades this one installation in place, always to the newest supported release:
// there is no pinned version. Any other command at `~/.local/bin/<id>` (Claude's official installer links there) belongs
// to whoever installed it: its version is reported and it is never replaced.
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
export type AntigravitySource = 'managed' | 'external';
/** `startedAt`: when an install or update in progress began (epoch ms). `command`, `source`, `progress`: Antigravity's only. */
type Row = { id: Harness; command?: string; state: 'missing' | 'installing' | 'ready' | 'failed'; version?: string;
  source?: AntigravitySource; error?: string; detail?: string; updateStatus?: UpdateResult['updateStatus'] | 'updating';
  progress?: { received: number; total?: number }; startedAt?: number };
export type AntigravityRow = Row;
/** Any other choice is an https address of the owner's. */
export const npmRegistries = { npmmirror: 'https://registry.npmmirror.com/', npmjs: 'https://registry.npmjs.org/' } as const;
const registryFile = 'harness-registry.json';
type RegistryChoice = { choice: 'npmmirror' | 'npmjs' | 'custom'; url: string };
const run = promisify(execFile);
const unavailable = (id: Harness) => `${labels[id]} 的命令没有报告受支持的版本。`;
const checkFailed = (id: Harness, from: string) => `无法从 npm 源 ${new URL(from).host} 查询 ${labels[id]} 的最新受支持版本` +
  `（不低于 ${minimumHarnessVersions[id]}），请检查主机网络或换一个 npm 源后重试。`;
const tooOld = (id: Harness, version: string) => `已安装的 ${labels[id]} ${version} 低于最低支持版本 ${minimumHarnessVersions[id]}。`;
const fixedPath = (platform: NodeJS.Platform) => `${platform === 'darwin' ? `${homebrewBin}:` : ''}/usr/local/bin:/usr/bin:/bin`;

/** `error`: why node does not answer. */
export type HarnessNode = { node?: string; version?: string; npm?: string; error?: string };

/** PATH's node directory first: a harness starts with `#!/usr/bin/env node`. */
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

/** `range`: the harness's engines.node; undefined: it can be installed. */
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

/** An address is normalized to its root (query and fragment dropped, the path ending in one `/`); undefined: not one we take. */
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

/** `error` is the one line Settings shows, `detail` what its 「复制详情」 copies. Both also go to the host's log. */
type Failure = { error: string; detail?: string };
const raise = ({ error, detail }: Failure) => new StepFailure('harness', error, detail);
const failureOf = (error: StepFailure): Failure => ({ error: error.message, ...(error.detail ? { detail: error.detail } : {}) });
function fail(error: string, detail?: string): never {
  throw raise({ error, detail });
}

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

/** Relative to ~/.local/bin. */
function linkTarget(pkg: Package): string {
  return join('..', 'lib', 'node_modules', pkg.name, pkg.binary);
}

function foreignInstall(id: string, path = `~/.local/bin/${id}`): string {
  return `${path} 不是主机安装的，请按原方式更新，或移走后由主机安装。`;
}

type HarnessExecutable = (id: Harness) => string | undefined;
type UpdateResult = { updateStatus: 'up-to-date' | 'updated' | 'failed'; error?: string; detail?: string };
export type HarnessNodeView = HarnessNode & { requirements: { harness: Harness; range: string; ok?: boolean }[] };
/** `spec`: `<name>@<version>`; `scratch` holds npm's cache and config. */
type Installer = (target: { spec: string; registry: string; npm: string; path: string }, prefix: string,
  scratch: string, signal: AbortSignal) => Promise<void>;
type Release = { version: string; engines?: string };

/**
 * How a harness reports its version, and which reported ones are releases of it (Pi 1.x, Claude Code 2.x): an older one
 * than the minimum is reported as such, anything else is no harness.
 */
const versionRules: Readonly<Record<Harness, { args: readonly string[]; reply: RegExp; release: RegExp }>> = {
  pi: { args: ['--offline', '--version'], reply: /^(\d+\.\d+\.\d+)$/, release: /^1(\.(0|[1-9]\d{0,3})){2}$/ },
  claude: { args: ['--version'], reply: /^(\d+\.\d+\.\d+)(?: \(Claude Code\))?$/, release: /^2(\.(0|[1-9]\d{0,3})){2}$/ },
  antigravity: { args: ['--version'], reply: /^(?:agy\s+)?(\d+\.\d+\.\d+)(?=\s|$)/m, release: /^\d+\.\d+\.\d+$/ },
};

function releaseVersion(id: Harness, version: unknown): version is string {
  return typeof version === 'string' && versionRules[id].release.test(version);
}

function supportedVersion(id: Harness, version: unknown): version is string {
  return releaseVersion(id, version) && compareVersions(version, minimumHarnessVersions[id]) >= 0;
}

/** undefined: an answer that is not `pkg`'s metadata; throws when unreachable. */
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

/** undefined: the registry cannot tell. */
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

type VersionReply = { stdout: string } | { error: unknown };

async function versionReply(id: Harness, bin: string, home: string, signal?: AbortSignal, timeoutMs = probeTimeoutMs,
  path = toolPath()): Promise<VersionReply> {
  const env = cleanEnv(home, path);
  try {
    return { stdout: (await run(bin, versionRules[id].args, {
      cwd: '/', env: id === antigravityId ? agyCommandEnv(env) : env, signal, timeout: timeoutMs, maxBuffer: 4096, killSignal: 'SIGKILL',
    })).stdout };
  } catch (error) { return { error }; }
}

function replyVersion(id: Harness, reply: VersionReply): string | undefined {
  const version = 'stdout' in reply ? versionRules[id].reply.exec(reply.stdout.trim())?.[1] : undefined;
  return releaseVersion(id, version) ? version : undefined;
}

function probeFailure(id: Harness, version: string, reply: VersionReply, paths: readonly [string | undefined, string][],
  timeoutMs: number): Failure {
  const command = `${id} ${versionRules[id].args.join(' ')}`;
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

/** npmmirror when none is saved or it is unreadable. */
export function savedRegistry(state?: string): string {
  if (!state) return npmRegistries.npmmirror;
  try {
    return registryUrl(record(JSON.parse(readFileSync(join(state, registryFile), 'utf8')))?.registry) ?? npmRegistries.npmmirror;
  } catch { return npmRegistries.npmmirror; }
}

async function saveRegistry(state: string, url: string): Promise<void> {
  await writeAsync(join(state, registryFile), Buffer.from(`${JSON.stringify({ registry: url })}\n`), 0o600);
}

// The harness facts `/status?harnesses=1` answers per Cell. Values are read in memory only and never reported: set/unset,
// present/absent and counts; no login is attempted, no model is called.

/** Read anew by every `statuses` call. `piBin` / `claudeBin` '': `pi` / `claude` on PATH; `profile` '': the default Cell. */
export type HarnessCell = {
  piBin: string; claudeBin: string; harnessRoot: string; profile: string;
};

/** Reported as set/unset, never a value. */
const settingsEnvKeys = ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CONFIG_DIR', 'BASH_DEFAULT_TIMEOUT_MS', 'BASH_MAX_TIMEOUT_MS'] as const;
/** What `claude setup-token` mints. */
const settingsTokenPrefix = 'sk-ant-oat01-';
const claudeVersionTimeoutMs = 10_000;
type ClaudeVersion = { version: string; error: string };

/** The shorter is padded with zeros; an unparsable one is false (compareVersions reads a pre-release instead). */
export function claudeVersionAtLeast(v: string, min: string): boolean {
  return [v, min].every(text => /^\d+(\.\d+)*$/.test(text)) && compareVersions(v, min) >= 0;
}

const setOrUnset = (v: string | undefined) => v ? 'set' : 'unset';

/** A credential file is stat'ed, never read. */
function filePresence(path: string): 'present' | 'absent' {
  try {
    statSync(path);
    return 'present';
  } catch { return 'absent'; }
}

function dirFact(path: string): cli.HarnessDir {
  let exists = false;
  try { exists = path !== '' && statSync(path).isDirectory(); } catch { /* missing */ }
  return path ? { path, exists } : { exists };
}

/** A key of another shape counts as absent; no counts when the file is unreadable or no JSON object. */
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
 * The warnings name what in the operator's settings works against a claude step: the env block applies over the step's
 * process env, so another value for one of the adapter's own switches (claudeStepEnv) overrides it; CLAUDE_CONFIG_DIR
 * there moves the native sessions away from the dir the locators read; sandbox.enabled runs the steps' Bash sandboxed.
 * The permission rule counts are facts only: under dontAsk a deny or ask rule refuses the step's matching tool call.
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

function execErrorText(error: unknown): string {
  const failed = error as { code?: unknown; signal?: unknown };
  if (typeof failed.code === 'number') return `exit status ${failed.code}`;
  if (typeof failed.signal === 'string') return `signal: ${failed.signal === 'SIGKILL' ? 'killed' : failed.signal}`;
  return messageOf(error);
}

function claudeVersionOf(reply: VersionReply): ClaudeVersion {
  if ('error' in reply) return { version: '', error: `claude --version: ${execErrorText(reply.error)}` };
  return { version: reply.stdout.trim().split(/\s+/)[0] ?? '', error: '' };
}

/** An optional field left '' or false is not set. */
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
  type Job = { pending: Promise<void>; previousVersion?: string; startedAt: number; progress?: Row['progress'] };
  const jobs = new Map<Harness, Job>();
  let registry = savedRegistry(state);
  // By the binary's identity, so a replaced binary is probed anew. A running probe is shared by every caller; a `keep`t
  // answer also goes to later ones.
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
  const command = (id: Harness) => join(prefix, 'bin', harnessFacts[id].command);
  // Session tools write inside registered workspaces; the harness they run must live outside them.
  const workspaceRoots = () => registeredWorkspaces ? registeredWorkspaces() : [workspace];
  const conflictOf = (path: string) => conflictingWorkspace(path, workspaceRoots());
  const separate = () => isAbsolute(home) && !conflictOf(prefix);

  const executable: HarnessExecutable = id => {
    if (!isCandidateHarness(id)) return undefined;
    const override = overrideOf(id);
    if (override) return overrideExecutable(override);
    const other = elsewhere(id);
    const bin = executableFile(command(id)) ?? (other && executableFile(other));
    return bin && separate() && !conflictOf(bin) ? bin : undefined;
  };
  /**
   * The command to use when nothing is at ~/.local/bin/<command>: Antigravity's from PATH and, on a Mac, the Claude Code
   * Homebrew or its npm installed.
   */
  function elsewhere(id: Harness): string | undefined {
    if (lstatSync(command(id), { throwIfNoEntry: false })) return;
    if (id === antigravityId) return lookPathSync(harnessFacts[id].command, env.PATH ?? '') ?? undefined;
    const brewed = join(homebrew, id);
    return process.platform === 'darwin' && id === 'claude' && executableFile(brewed) ? brewed : undefined;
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

  /** Antigravity's rows name its command, which is not its id, and who installed it. */
  const named = (id: Harness) => id === antigravityId ? { id, command: harnessFacts[id].command } : { id };
  function sourceOf(id: Harness): Pick<Row, 'source'> {
    if (id !== antigravityId) return {};
    const override = overrideOf(id);
    if (!override && agyInstaller?.owns(command(id))) return { source: 'managed' };
    const found = override ? overrideExecutable(override) : lstatSync(command(id), { throwIfNoEntry: false }) || elsewhere(id);
    return found ? { source: 'external' } : {};
  }

  async function detected(id: Harness): Promise<Row> {
    const bin = executable(id);
    const version = bin ? await inspect(id, bin) : undefined;
    const row = { ...named(id), ...sourceOf(id) };
    if (supportedVersion(id, version)) return { ...row, state: 'ready', version };
    const present = bin || lstatSync(command(id), { throwIfNoEntry: false }) || (id === antigravityId ? elsewhere(id) : overrideOf(id));
    const failure = failures.get(id) ?? (version ? { error: tooOld(id, version) } : present ? { error: unavailable(id) } : undefined);
    return failure ? { ...row, state: 'failed', ...failure } : { ...row, state: 'missing' };
  }

  function installing(id: Harness): Row | undefined {
    const job = jobs.get(id);
    if (!job) return;
    return { ...named(id), state: 'installing', ...(job.previousVersion ? { version: job.previousVersion, updateStatus: 'updating' } : {}),
      ...(job.progress ? { progress: job.progress } : {}), startedAt: job.startedAt };
  }

  /** The same probe as the snapshot's `ready`. Never rejects. */
  async function ready(id: Harness): Promise<boolean> {
    const bin = executable(id);
    return !!bin && supportedVersion(id, await inspect(id, bin));
  }

  async function status(id: Harness): Promise<Row> {
    const active = installing(id);
    if (active) return active;
    const row = await detected(id);
    return installing(id) ?? { ...row, ...updates.get(id) };
  }

  /** Atomic; npm already does this for Pi. */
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

  /** A failed step throws a StepFailure that says which one and why. */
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

  function failed(id: Harness, action: '安装' | '更新', error: unknown): Failure {
    const failure = error instanceof StepFailure ? failureOf(error)
      : { error: `${action}时出错：${redactedTail(messageOf(error), [[home, '~']])}` };
    console.error(`[harnesses] ${labels[id]} ${action}失败：${failure.error}${failure.detail ? `\n${failure.detail}` : ''}`);
    return failure;
  }

  /** Something at ~/.local/bin/<command> other than the link npm or this workstation makes there. */
  function foreign(id: Harness): boolean {
    const path = command(id);
    try {
      if (!lstatSync(path, { throwIfNoEntry: false })) return false;
      if (id === antigravityId) return !agyInstaller?.owns(path);
      const pkg = packageFor(id);
      return !pkg || readlinkSync(path) !== linkTarget(pkg);
    } catch { return true; }
  }

  function unmanaged(id: Harness) {
    if (overrideOf(id)) return `This harness is set by ${overrideEnv[id]}; manage it outside the workstation.`;
    if (foreign(id)) return foreignInstall(harnessFacts[id].command);
    const other = elsewhere(id);
    if (id !== antigravityId) return other && foreignInstall(id, other);
    if (other) return `PATH 上的 ${harnessFacts[id].command}（${other.replace(home, '~')}）不是主机安装的，请按原方式更新。`;
    if (!agyInstaller) return 'Antigravity 的安装执行器未配置。';
  }

  function newestRelease(id: Harness, pkg: Package, from: string, signal: AbortSignal = abort.signal) {
    return latestRelease(id, pkg, from, signal, request).catch(() => undefined);
  }

  async function installAgy(job: Job): Promise<boolean> {
    return (await agyInstaller!.install({ home, workspace, signal: abort.signal,
      ...(job.previousVersion ? { currentVersion: job.previousVersion } : {}), ...(registeredWorkspaces ? { registeredWorkspaces } : {}),
      progress: (received, total) => { job.progress = { received, ...(total !== undefined ? { total } : {}) }; } })).changed;
  }

  /** Whether it changed anything, or why it was refused. A failed step throws. */
  async function installPackage(id: Harness, { previousVersion }: Job): Promise<boolean | string> {
    const pkg = packageFor(id)!;
    // Without a Node on PATH npm cannot run at all: say so before asking the registry.
    const absent = nodeRefusal(labels[id], undefined, await probeNode(env, probeTimeout));
    if (absent) return absent;
    // No fallback: without an answer from the chosen registry nothing is installed.
    const from = registry;
    const release = await newestRelease(id, pkg, from);
    if (!release) return checkFailed(id, from);
    if (previousVersion && compareVersions(release.version, previousVersion) <= 0) return false;
    await installVersion(id, pkg, release, from);
    return true;
  }

  async function perform(id: Harness, job: Job): Promise<void> {
    let failure: Failure | undefined;
    let changed = false;
    try {
      const done = await (id === antigravityId ? installAgy(job) : installPackage(id, job));
      if (typeof done === 'string') failure = { error: done };
      else changed = done;
    } catch (error) { failure = failed(id, job.previousVersion ? '更新' : '安装', error); }
    if (job.previousVersion) {
      updates.set(id, failure ? { updateStatus: 'failed', ...failure } : { updateStatus: changed ? 'updated' : 'up-to-date' });
    } else if (failure) failures.set(id, failure);
  }

  function startJob(id: Harness, previousVersion?: string) {
    const job: Job = { pending: Promise.resolve(), previousVersion, startedAt: Date.now() };
    jobs.set(id, job);
    job.pending = perform(id, job).finally(() => {
      jobs.delete(id);
      for (const listener of settled) listener();
    });
  }

  /** npm has no package of it for this platform. */
  const unsupported = (id: Harness) => id !== antigravityId && !packageFor(id);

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
    if (unsupported(id)) failures.set(id, { error: `此平台不支持安装 ${labels[id]}。` });
    else startJob(id);
  }

  async function update(id: Harness, authorize: () => void): Promise<void> {
    if (jobs.has(id)) return;
    const current = await detected(id);
    authorize();
    if (jobs.has(id)) return;
    const refused = unmanaged(id) ??
      (unsupported(id) ? `此平台不支持更新 ${labels[id]}。`
        : current.state !== 'ready' || !current.version ? `请先装好 ${labels[id]} 再更新。` : undefined);
    if (refused) updates.set(id, { updateStatus: 'failed', error: refused });
    else startJob(id, current.version);
  }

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

  /** An install in progress keeps its own registry. Answers why it refused the choice, or undefined. */
  async function setRegistry(choice: unknown, authorize: () => void): Promise<string | undefined> {
    const url = registryUrl(choice);
    if (!url) return '请填写 https 开头的 npm 源地址（不含用户名和密码）。';
    authorize();
    if (state) await saveRegistry(state, url);
    registry = url;
  }

  /** Probed without account state (HOME /dev/null); the answer is kept per binary. */
  async function claudeVersion(path: string): Promise<ClaudeVersion> {
    let info;
    try { info = await stat(path, { bigint: true }); } catch (error) { return { version: '', error: messageOf(error) }; }
    return probe(`claude\0${path}\0${info.ino}\0${info.mtimeNs}\0${info.ctimeNs}`,
      () => versionReply('claude', path, '/dev/null', abort.signal, claudeVersionTimeoutMs, toolPath(env)).then(claudeVersionOf), true);
  }

  /** Credential files are stat'ed, never read. Every Cell's claude steps run on the operator's ~/.claude. */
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
    const agy: cli.HarnessStatus = { bin: harnessFacts.antigravity.command, found: false };
    const agyPath = executable(antigravityId);
    if (agyPath) {
      const version = await inspect(antigravityId, agyPath);
      const supported = supportedVersion(antigravityId, version);
      const versionError = supported ? undefined : version ? tooOld(antigravityId, version) : unavailable(antigravityId);
      Object.assign(agy, { found: true, path: agyPath, ...(version ? { version } : {}), min_version: minimumAgyVersion,
        verified: supported, ...(versionError ? { version_error: versionError } : {}) });
    }
    return { pi: omitEmpty(pi), claude: omitEmpty(cl), antigravity: omitEmpty(agy) };
  }

  async function close() {
    abort.abort();
    await Promise.allSettled([...[...jobs.values()].map(job => job.pending), ...probes.values()]);
  }
  /** `listener` runs when an install or update has ended, whatever its outcome. */
  const onSettled = (listener: () => void) => { settled.add(listener); };
  const antigravity = {
    executable: () => executable(antigravityId), status: () => status(antigravityId),
    initialize: (authorize: () => void) => initialize(antigravityId, authorize),
    update: (authorize: () => void) => update(antigravityId, authorize), get busy() { return jobs.has(antigravityId); },
  };
  return { executable, revision, ready, initialize, update, snapshot, setRegistry, statuses, close, onSettled, nodeView,
    antigravity, get busy() { return jobs.size > 0; } };
}
