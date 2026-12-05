import { lstatSync, readdirSync, readlinkSync, rmSync, symlinkSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { readSmallFile as readStateFile, writeFileAtomic } from './state-file.ts';
import { placeDirectory } from './tailscale-install.ts';
import { download, fail, linuxArch, messageOf, redactedTail, runFile, urlCredentials } from './tool-install.ts';
import type { Origin } from './tool-install.ts';

// Kiri's on-demand install (polyforge#286 dev.31; Settings › 开发环境 › 容器引擎): the container engine the host runs
// for its terminals and agents, never shipped in the image. One file of Kiri's GitHub release, the full Debian package
// kiri_<version>_<arch>.deb (the engine, and the docker CLI and buildx Kiri brings with it, ENGINE-EXP §2.2), pinned
// below by its size and sha256 (the digest GitHub records for the asset; the release's SHA256SUMS says the same): a
// download that differs is refused before anything of it runs. Four files of it — kiri, kiri-init, docker,
// docker-buildx — land in <state>/containers/bin/<version>/ (one rename of a checked directory); <state>/containers/
// current (one line, the version) names the one the launcher has the engine gate run (launcher/container-engine.mjs,
// kiri/engine-gate.mjs). The docker CLI is reached as ~/.local/bin/docker (on the image's PATH, as gh is) and buildx as
// ~/.docker/cli-plugins/docker-buildx, both symbolic links into that directory, made only where nothing else is.
// A station that died during an install left its scratch directory (.pf-kiri-*) in bin/: the next one removes it.
// Upgrading Kiri: bump kiriVersion and both pins from the release's SHA256SUMS (and its asset sizes), once the
// release's engine passes ENGINE-EXP's checks; the launcher restarts the engine on it when the owner enables it again.

export const kiriVersion = '0.3.0';
/** The release files by Debian architecture: name, bytes and sha256 as GitHub records them for v0.3.0. */
export const kiriPackages: Record<string, { file: string; size: number; sha256: string }> = {
  amd64: { file: 'kiri_0.3.0_amd64.deb', size: 58_099_116, sha256: '0faaa0ed2f8af21c4bf37684061978403c97385bfd23a1515239caa210197afc' },
  arm64: { file: 'kiri_0.3.0_arm64.deb', size: 47_246_740, sha256: '82eec4003843ec8804df6891871cc94f48f3315d3573da58c4a31820ea95ad1a' },
};
export const kiriReleaseBase = 'https://github.com/libracoder/kiri/releases/download';
/** What the package holds of ours, by where it lands: the engine, its init, the docker CLI and buildx. */
export const kiriFiles = {
  kiri: './usr/bin/kiri', 'kiri-init': './usr/bin/kiri-init', docker: './usr/libexec/kiri/bin/docker',
  'docker-buildx': './usr/libexec/kiri/cli-plugins/docker-buildx',
} as const;
const versionPattern = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;
const scratchPrefix = '.pf-kiri-';
const maxPackageBytes = 200 * 1024 * 1024;
const github: Origin = { host: 'github.com', name: 'GitHub', size: bytes => `${bytes} 字节`, stallHint: true };

export type EngineInstallTimeouts = { downloadMs: number; stallMs: number; extractMs: number; probeMs: number };
export const defaultEngineTimeouts: EngineInstallTimeouts = { downloadMs: 30 * 60_000, stallMs: 120_000, extractMs: 300_000, probeMs: 30_000 };
export type EngineInstallStep = 'download' | 'verify' | 'extract' | 'check';
export type EngineInstallProgress = { step: EngineInstallStep; version?: string; received?: number; total?: number };
/** The release this station installs: Kiri's version, the package and where it is downloaded from. */
export type KiriRelease = { version: string; file: string; size: number; sha256: string; url: string };

export type EnginePaths = { root: string; bin: string; current: string };
/** <state>/containers and what the station keeps in it (the launcher adds engine.json and engine.log, the gate home/ and lib/). */
export function enginePaths(state: string): EnginePaths {
  const root = join(state, 'containers');
  return { root, bin: join(root, 'bin'), current: join(root, 'current') };
}

/** The pinned release for this machine, or undefined where Kiri publishes none (not Linux amd64/arm64). */
export function pinnedRelease(platform: string = process.platform, arch: string = process.arch): KiriRelease | undefined {
  const debian = linuxArch(platform, arch);
  const pin = debian ? kiriPackages[debian] : undefined;
  return pin && { version: kiriVersion, ...pin, url: `${kiriReleaseBase}/v${kiriVersion}/${pin.file}` };
}

/** The version `current` names, when its four files are there as regular files. */
export function installedEngine(state: string): string | undefined {
  const paths = enginePaths(state);
  const file = readStateFile(paths.current, 64);
  let version: string | undefined;
  try { version = file.kind === 'file' ? new TextDecoder('utf-8', { fatal: true }).decode(file.bytes).trim() : undefined; }
  catch { version = undefined; }
  if (!version || !versionPattern.test(version)) return;
  try {
    for (const name of Object.keys(kiriFiles)) if (!lstatSync(join(paths.bin, version, name)).isFile()) return;
  } catch { return; }
  return version;
}

/** Names `version` in `current` with one rename: the launcher reads it at every start. */
export function writeCurrent(state: string, version: string): void {
  writeFileAtomic(enginePaths(state).current, `${version}\n`);
}

/** A station that died during an install left its scratch directory behind. */
export function reapInstallLeftovers(state: string): void {
  const { bin } = enginePaths(state);
  try {
    for (const name of readdirSync(bin)) if (name.startsWith(scratchPrefix)) rmSync(join(bin, name), { recursive: true, force: true });
  } catch { /* no bin yet */ }
}

/** Removes every version directory but `keep`. */
export async function pruneVersions(state: string, keep: Iterable<string | undefined>): Promise<void> {
  const kept = new Set([...keep].filter((value): value is string => typeof value === 'string' && versionPattern.test(value)));
  const { bin } = enginePaths(state);
  let names: string[];
  try { names = readdirSync(bin); } catch { return; }
  for (const name of names) {
    if (versionPattern.test(name) && !kept.has(name)) await rm(join(bin, name), { recursive: true, force: true }).catch(() => {});
  }
}

/** A tool's output for a failure's detail: ANSI gone, HOME shortened, credentials masked, its last 40 lines. */
export function cleanOutput(text: string, home = ''): string {
  return redactedTail(text, [urlCredentials], [[home, '~']]);
}

/** Where the docker CLI and buildx are linked: ~/.local/bin/docker and ~/.docker/cli-plugins/docker-buildx. */
export function cliLinks(home: string): { docker: string; buildx: string } {
  return { docker: join(home, '.local', 'bin', 'docker'), buildx: join(home, '.docker', 'cli-plugins', 'docker-buildx') };
}

/**
 * Points ~/.local/bin/docker and ~/.docker/cli-plugins/docker-buildx at `version`'s files: made where nothing is, moved
 * where they are links into <state>/containers/bin/, left alone where the owner put something else. Answers which
 * of the two are ours now.
 */
export async function linkCli(state: string, home: string, version: string): Promise<{ docker: boolean; buildx: boolean }> {
  const { bin } = enginePaths(state);
  const links = cliLinks(home);
  const ours = { docker: false, buildx: false };
  for (const [key, link, name] of [['docker', links.docker, 'docker'], ['buildx', links.buildx, 'docker-buildx']] as const) {
    const target = join(bin, version, name);
    await mkdir(join(link, '..'), { recursive: true, mode: 0o755 });
    let info;
    try { info = lstatSync(link); } catch { info = undefined; }
    if (info && !(info.isSymbolicLink() && readlinkSync(link).startsWith(`${bin}/`))) continue;
    if (info && readlinkSync(link) === target) { ours[key] = true; continue; }
    // A new link next to the old one, then one rename: a terminal never finds the command missing.
    const temp = `${link}.pf-new`;
    rmSync(temp, { force: true });
    symlinkSync(target, temp);
    await rename(temp, link);
    ours[key] = true;
  }
  return ours;
}

export type EngineInstallOptions = {
  state: string;
  signal: AbortSignal;
  progress: (update: Partial<EngineInstallProgress>) => void;
  /** The download's fetch; tests serve their own package. */
  request?: typeof fetch;
  /** The release to install: the pinned one; tests pass their own package's pins. */
  release: KiriRelease;
  timeouts?: Partial<EngineInstallTimeouts>;
  home?: string;
};

/**
 * Installs `release` into <state>/containers/bin/<version>/ and answers its version; `current` and the CLI links are
 * left to the caller. Downloaded into a scratch directory inside bin/, checked against the pinned size and sha256,
 * its four files taken out with dpkg-deb and tar, each run once (`--version`), then moved into place with one rename.
 */
export async function installEngine({ state, signal, progress, request = fetch, release, timeouts: overrides = {},
  home = '' }: EngineInstallOptions): Promise<string> {
  const timeouts = { ...defaultEngineTimeouts, ...overrides };
  const paths = enginePaths(state);
  const { version, file, url } = release;
  progress({ step: 'download', version, received: 0 });
  await mkdir(paths.bin, { recursive: true, mode: 0o700 })
    .catch(error => fail('install-failed', `无法创建容器引擎的安装目录：${cleanOutput(messageOf(error), home)}`));
  await chmod(paths.root, 0o700).catch(() => {});
  const scratch = await mkdtemp(join(paths.bin, scratchPrefix))
    .catch(error => fail('install-failed', `无法创建临时目录：${cleanOutput(messageOf(error), home)}`));
  try {
    const archive = join(scratch, file);
    const { digests, size } = await download(request, url, archive, { origin: github, name: 'Kiri', limit: maxPackageBytes,
      downloadMs: timeouts.downloadMs, stallMs: timeouts.stallMs, signal, hashes: ['sha256'],
      progress: (received, total) => progress({ received, ...(total ? { total } : {}) }) });
    progress({ step: 'verify' });
    const sha256 = digests.sha256.toString('hex');
    if (sha256 !== release.sha256 || size !== release.size) {
      fail('verify-failed', `${file} 与钉住的 sha256 不一致，已拒绝安装。`,
        `地址：${url}\n期望 sha256：${release.sha256}（${release.size} 字节）\n实际 sha256：${sha256}（${size} 字节）`);
    }
    progress({ step: 'extract' });
    const unpacked = join(scratch, 'package');
    await mkdir(unpacked);
    const extracted = await runFile('/bin/bash', ['-o', 'pipefail', '-c',
      'dpkg-deb --fsys-tarfile "$1" | tar -x -C "$2" --no-same-owner --no-same-permissions -f - "${@:3}"', 'extract',
      archive, unpacked, ...Object.values(kiriFiles)],
    { timeoutMs: timeouts.extractMs, signal, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } });
    signal.throwIfAborted();
    if (extracted.code !== 0) {
      fail('install-failed', `解开 ${file} 失败（退出码 ${extracted.code ?? '无'}）。`,
        cleanOutput(`${extracted.stdout}\n${extracted.stderr}\n${extracted.error ?? ''}`, home).replaceAll(scratch, '<临时目录>'));
    }
    await rm(archive, { force: true });
    progress({ step: 'check' });
    const dir = join(scratch, version);
    await mkdir(dir, { mode: 0o755 });
    for (const [name, inside] of Object.entries(kiriFiles)) {
      const from = join(unpacked, inside);
      if (!(await lstat(from).catch(() => undefined))?.isFile()) fail('install-failed', `${file} 里没有 ${inside.slice(2)}。`);
      await rename(from, join(dir, name));
      await chmod(join(dir, name), 0o755);
    }
    await rm(unpacked, { recursive: true, force: true });
    const env = { PATH: `${dir}:/usr/bin:/bin`, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', HOME: '/nonexistent' };
    for (const [name, args, expect] of [['kiri', ['--version'], new RegExp(`^kiri ${version.replaceAll('.', '\\.')}$`)],
      ['docker', ['--version'], /^Docker version \d+\.\d+\.\d+/], ['docker-buildx', ['version'], /^github\.com\/docker\/buildx v\d/]] as const) {
      const checked = await runFile(join(dir, name), [...args], { timeoutMs: timeouts.probeMs, signal, env });
      signal.throwIfAborted();
      const said = checked.stdout.split('\n')[0]?.trim() ?? '';
      if (checked.code !== 0 || !expect.test(said)) {
        fail('install-failed', `下载的 ${name} 不能运行或版本不对，已拒绝安装。`,
          cleanOutput(`${name} ${args.join(' ')}\n${checked.stdout}\n${checked.stderr}\n${checked.error ?? ''}`, home));
      }
    }
    await placeDirectory(dir, join(paths.bin, version), join(scratch, 'replaced'))
      .catch(error => fail('install-failed', `无法放置 Kiri ${version}：${cleanOutput(messageOf(error), home)}`));
    console.warn(`[containers] 已安装 Kiri ${version}（<state>/containers/bin/${version}）。`);
    return version;
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}
