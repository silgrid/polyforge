import { readlinkSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, rename, rm, symlink } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { agyCommandEnv, compareVersions, minimumAgyVersion, object as record,
  type AgyInstaller, type AgyInstallInput, type AgyInstallResult } from '@polyforge/contract';
import { conflictingWorkspace } from '@polyforge/workspace';
import { runFile, StepFailure } from '@polyforge/kernel';
import { download, fetchBytes, megabytes, redactedTail, runLong, seconds, type Origin } from './tool-install.ts';

export { minimumAgyVersion };
export type { AgyInstaller };

function fail(message: string, detail?: string): never {
  throw new StepFailure('agy-install', message, detail);
}

// The host's controlled install for the Antigravity CLI: a package manifest selects the release for this platform and
// architecture, its SHA512 is checked, the tarball is unpacked and its command answers the selected version before
// the managed directory and ~/.local/bin/agy switch atomically. A failure leaves the previous installation in place.
// The command is agy; antigravity is the harness id this installer serves.
export const agyCommandName = 'agy';
export const agyManagedLink = '../share/pf-antigravity/current/agy';
const scratchPrefix = '.pf-agy-';
const maxManifestBytes = 1024 * 1024;
const maxTarballBytes = 512 * 1024 * 1024;
const managedRootName = 'pf-antigravity';

/** A release manifest: the official flat per-platform shape or the controlled package-keyed shape. */
export type AgyManifest = {
  version: string;
  url?: string;
  sha512?: string;
  binary?: string;
  packages?: Record<string, { url: string; sha512: string; binary?: string }>;
};
export type AgyTimeouts = { manifestMs: number; downloadMs: number; stallMs: number; extractMs: number; probeMs: number };
const defaultTimeouts: AgyTimeouts = {
  manifestMs: 120_000, downloadMs: 30 * 60_000, stallMs: 120_000, extractMs: 120_000, probeMs: 30_000,
};
export type AgyInstallerOptions = {
  home?: string;
  workspace: string;
  registeredWorkspaces?: () => readonly string[];
  request?: typeof fetch;
  manifest?: AgyManifest | (() => AgyManifest | Promise<AgyManifest>);
  manifestUrl?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  timeouts?: Partial<AgyTimeouts>;
};

const platformKeys: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  linux: { x64: 'linux-x64', arm64: 'linux-arm64' },
  darwin: { x64: 'darwin-x64', arm64: 'darwin-arm64' },
};
/** The manifest key of this platform and architecture, or undefined where the controller publishes none. */
export function agyPackageKey(platform: string, arch: string): string | undefined {
  return platformKeys[platform]?.[arch];
}

/** Official public per-platform manifest file names (different from the internal package keys above). */
const officialManifestFiles: Readonly<Record<string, string>> = {
  'linux-x64': 'linux_amd64', 'darwin-arm64': 'darwin_arm64',
};
const officialManifestBase = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app';

/** The official manifest URL for this host platform/arch, or undefined where none is published. */
export function agyManifestUrl(platform: NodeJS.Platform, arch: string, base = officialManifestBase): string | undefined {
  const key = agyPackageKey(platform, arch);
  const file = key ? officialManifestFiles[key] : undefined;
  return file ? `${base.replace(/\/+$/, '')}/manifests/${file}.json` : undefined;
}

const plainVersion = (value: unknown): string | undefined =>
  typeof value === 'string' && /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(value) ? value : undefined;

const sha512Bytes = (value: string): Buffer | undefined => {
  if (/^[0-9a-fA-F]{128}$/.test(value)) return Buffer.from(value, 'hex');
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    const bytes = Buffer.from(value, 'base64');
    if (bytes.length === 64) return bytes;
  }
  return undefined;
};

function binaryPath(value: unknown, fallback = 'agy'): string {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !value || value.startsWith('/') || value.includes('\\')) {
    fail('Antigravity 的软件包清单里的可执行文件路径无效。');
  }
  const parts = value.split('/').filter(part => part !== '');
  if (!parts.length || parts.some(part => part === '.' || part === '..') || parts.join('/') !== value) {
    fail('Antigravity 的软件包清单里的可执行文件路径无效。');
  }
  return value;
}

const reportedVersion = (stdout: string): string | undefined => {
  let found: string | undefined;
  for (const line of stdout.split('\n')) {
    const match = /^(?:(?:agy|antigravity)\s+)?(\d+\.\d+\.\d+)(?:\s|$)/.exec(line.trim());
    if (match) { found = match[1]; break; }
  }
  return found;
};

/** Installs the controlled Antigravity package and returns the port createHarnesses injects. */
export function createAgyInstaller(options: AgyInstallerOptions): AgyInstaller {
  const {
    workspace, registeredWorkspaces, request = fetch, manifestUrl, platform = process.platform,
    arch = process.arch, timeouts: overrides = {},
  } = options;
  const timeouts = { ...defaultTimeouts, ...overrides };
  const homeOf = (input: AgyInstallInput) => input.home || options.home || '';
  const owns = (command: string): boolean => {
    try { return readlinkSync(command) === agyManagedLink; } catch { return false; }
  };

  async function loadManifest(signal: AbortSignal): Promise<unknown> {
    if (options.manifest !== undefined) return typeof options.manifest === 'function' ? options.manifest() : options.manifest;
    if (!manifestUrl) fail('没有配置 Antigravity 的软件包清单。');
    let url: URL;
    try { url = new URL(manifestUrl); } catch { fail('Antigravity 的软件包清单地址无效。'); }
    if (url.protocol !== 'https:') fail('Antigravity 的软件包清单地址必须是 https。');
    const origin: Origin = { host: url.hostname, name: 'Antigravity', size: bytes => megabytes(bytes), stallHint: true };
    const body = await fetchBytes(request, manifestUrl, origin, '读取 Antigravity 的软件包清单', maxManifestBytes,
      timeouts.manifestMs, signal);
    try { return JSON.parse(body.toString('utf8')); }
    catch { fail('Antigravity 的软件包清单不是有效的 JSON。'); }
  }

  function selectPackage(manifest: unknown, key: string) {
    const doc = record(manifest);
    const version = plainVersion(doc?.version);
    if (!version) fail('Antigravity 的软件包清单没有有效的版本。');
    if (compareVersions(version, minimumAgyVersion) < 0) {
      fail(`Antigravity 的软件包版本 ${version} 低于最低支持版本 ${minimumAgyVersion}，已拒绝安装。`);
    }
    const official = typeof doc?.url === 'string' || typeof doc?.sha512 === 'string';
    const packages = record(doc?.packages);
    const entry = official ? doc : record(packages?.[key]);
    if (!official && !entry) fail(`Antigravity 的软件包清单里没有 ${key} 的安装包。`);
    const rawUrl = typeof entry?.url === 'string' ? entry.url : '';
    let url: URL;
    try { url = new URL(rawUrl); } catch { fail(`Antigravity 的软件包清单里 ${key} 的地址无效。`); }
    if (url.protocol !== 'https:') fail(`Antigravity 的软件包清单里 ${key} 的地址必须是 https。`);
    const sha512 = typeof entry?.sha512 === 'string' ? sha512Bytes(entry.sha512.trim()) : undefined;
    if (!sha512) fail(`Antigravity 的软件包清单里 ${key} 的 SHA512 无效。`);
    return { version, url, sha512, binary: binaryPath(entry?.binary, official ? 'antigravity' : 'agy') };
  }

  async function install(input: AgyInstallInput): Promise<AgyInstallResult> {
    const { signal } = input;
    signal.throwIfAborted();
    const key = agyPackageKey(platform, arch);
    if (!key) fail(`此主机平台（${platform}/${arch}）没有可安装的 Antigravity。`);
    const home = homeOf(input);
    const prefix = join(home, '.local');
    const commandPath = join(prefix, 'bin', agyCommandName);
    const roots = input.registeredWorkspaces ? input.registeredWorkspaces()
      : registeredWorkspaces ? registeredWorkspaces() : [input.workspace || workspace];
    const conflict = isAbsolute(home) ? conflictingWorkspace(prefix, roots) : undefined;
    if (!isAbsolute(home) || conflict) {
      fail(`Antigravity 的安装目录 ~/.local 必须在工作空间${conflict ? ` ${conflict} ` : ''}之外。`);
    }
    if (!owns(commandPath) && await lstat(commandPath).catch(() => undefined)) {
      fail(`~/.local/bin/${agyCommandName} 不是主机安装的，请按原方式更新，或移走后由主机安装。`);
    }
    const selected = selectPackage(await loadManifest(signal), key);
    if (input.currentVersion && compareVersions(selected.version, input.currentVersion) <= 0) {
      return { version: input.currentVersion, changed: false };
    }
    signal.throwIfAborted();
    await mkdir(join(prefix, 'bin'), { recursive: true, mode: 0o755 });
    const managedRoot = join(prefix, 'share', managedRootName);
    await mkdir(managedRoot, { recursive: true, mode: 0o755 });
    const scratch = await mkdtemp(join(prefix, scratchPrefix));
    let installedDir: string | undefined;
    let switched = false;
    try {
      const asset = basename(selected.url.pathname) || `agy-${selected.version}.tar.gz`;
      const tarball = join(scratch, asset);
      const origin: Origin = { host: selected.url.hostname, name: 'Antigravity', size: bytes => megabytes(bytes), stallHint: true };
      const { digests } = await download(request, selected.url.href, tarball, {
        origin, name: 'Antigravity', limit: maxTarballBytes, downloadMs: timeouts.downloadMs, stallMs: timeouts.stallMs,
        signal, hashes: ['sha512'], progress: input.progress ?? (() => {}),
      });
      signal.throwIfAborted();
      if (!digests.sha512.equals(selected.sha512)) {
        fail(`Antigravity ${selected.version} 的安装包 SHA512 不匹配，已拒绝安装。`,
          `地址：${selected.url.href}\n期望 sha512：${selected.sha512.toString('hex')}\n实际 sha512：${digests.sha512.toString('hex')}`);
      }
      const extractDir = join(scratch, 'extract');
      await mkdir(extractDir, { recursive: true, mode: 0o700 });
      const extracted = await runLong('tar', ['-xzf', tarball, '-C', extractDir, '--no-same-owner'], {
        env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: scratch, TMPDIR: scratch, LC_ALL: 'C.UTF-8' },
        signal, timeoutMs: timeouts.extractMs, maxOutput: 64 * 1024, pidFile: join(scratch, 'tar.pid'),
        pidFileError: '[agy-install] 无法记录 tar 进程', onOutput: () => {},
      });
      signal.throwIfAborted();
      const detail = redactedTail(extracted.output, [], [[scratch, '<临时目录>'], [home, '~']]);
      if (extracted.timedOut) fail(`解压 Antigravity 安装包超过 ${seconds(timeouts.extractMs)}没有完成。`, detail);
      if (extracted.code !== 0) {
        fail(`解压 Antigravity 安装包失败${extracted.code !== null ? `（退出码 ${extracted.code}）` : ''}。`, detail);
      }
      const binary = join(extractDir, selected.binary);
      if (!(await lstat(binary).catch(() => undefined))?.isFile()) fail(`Antigravity 安装包里没有 ${selected.binary}。`);
      await chmod(binary, 0o755);
      const checked = await runFile(binary, ['--version'], {
        timeoutMs: timeouts.probeMs, signal,
        env: agyCommandEnv({ PATH: '/usr/local/bin:/usr/bin:/bin', HOME: scratch, TMPDIR: scratch, LC_ALL: 'C.UTF-8' }), maxBuffer: 4096,
      });
      signal.throwIfAborted();
      const reported = reportedVersion(checked.stdout);
      if (checked.timedOut) fail(`检查 Antigravity 版本超过 ${seconds(timeouts.probeMs)}没有完成。`);
      if (checked.code !== 0) {
        fail(checked.code !== null ? `检查 Antigravity 版本失败（退出码 ${checked.code}）。`
          : `检查 Antigravity 版本失败（${checked.error ?? '没有退出'}）。`,
        redactedTail(`${checked.stdout}\n${checked.stderr}`, [], [[scratch, '<临时目录>'], [home, '~']]));
      }
      if (reported !== selected.version) {
        fail(reported ? `下载的 Antigravity 报告版本 ${reported}，不是 ${selected.version}，已拒绝安装。`
          : `下载的 Antigravity 不能运行（${checked.code !== null ? `退出码 ${checked.code}` : checked.error ?? '没有退出'}）。`,
        redactedTail(`${checked.stdout}\n${checked.stderr}`, [], [[scratch, '<临时目录>'], [home, '~']]));
      }
      if (selected.binary !== 'agy') await symlink(selected.binary, join(extractDir, 'agy'));
      const versionName = `${selected.version}-${process.pid}-${Date.now()}`;
      const versionsDir = join(managedRoot, 'versions');
      await mkdir(versionsDir, { recursive: true, mode: 0o755 });
      const versionDir = join(versionsDir, versionName);
      await rename(extractDir, versionDir);
      installedDir = versionDir;
      let createdLink = false;
      if (!owns(commandPath)) {
        if (await lstat(commandPath).catch(() => undefined)) {
          fail(`~/.local/bin/${agyCommandName} 不是主机安装的，请按原方式更新，或移走后由主机安装。`);
        }
        const nextLink = join(prefix, 'bin', `.${agyCommandName}-${process.pid}-${Date.now()}`);
        await symlink(agyManagedLink, nextLink);
        await rename(nextLink, commandPath);
        createdLink = true;
      }
      const currentPath = join(managedRoot, 'current');
      const nextCurrent = join(managedRoot, `.current-${process.pid}-${Date.now()}`);
      try {
        await symlink(`versions/${versionName}`, nextCurrent);
        await rename(nextCurrent, currentPath);
        switched = true;
      } catch (error) {
        await rm(nextCurrent, { force: true }).catch(() => {});
        if (createdLink) await rm(commandPath, { force: true }).catch(() => {});
        throw error;
      }
      return { version: selected.version, changed: true };
    } catch (error) {
      if (installedDir && !switched) await rm(installedDir, { recursive: true, force: true }).catch(() => {});
      throw error;
    } finally {
      await rm(scratch, { recursive: true, force: true }).catch(() => {});
    }
  }

  return { owns, install };
}
