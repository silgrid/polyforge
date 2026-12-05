import { createPublicKey, verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { lstatSync, readdirSync, rmSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { readSmallFile as readStateFile, writeFileAtomic } from './state-file.ts';
import { download, fail, fetchBytes, linuxArch, messageOf, redactedTail, runFile, urlCredentials } from './tool-install.ts';
import type { Origin } from './tool-install.ts';

// 「对外访问」's on-demand install (polyforge#286 D25, plan §4.2): the official Tailscale client from
// pkgs.tailscale.com, never shipped in the image and never put on PATH (a terminal or a step does not stumble on it).
// The stable index (`stable/?mode=json`) names the version and the tarball; the tarball is checked twice before
// anything of it runs: its published .sha256, and Tailscale's own distsign chain — the signing-key bundle
// `distsign.pub` must carry a signature of one of the two root keys pinned below
// (clientupdate/distsign/roots/{crawshaw-root,distsign-prod-root-1-pub}.pem at v1.104.7), and `<tarball>.sig` one of a
// key in that bundle over blake2s256(tarball) ‖ uint64le(length) (clientupdate/distsign/distsign.go).
// `tailscale` and `tailscaled` land in <state>/tailscale/bin/<version>/; <state>/tailscale/current (one line, the
// version) names the one the Bundle launcher runs and is replaced with one rename. The previous version's directory
// stays for the launcher's restart fallback (launcher/supervise.mjs).
// A test (and only a test: the environment, never the page) may set PF_STATION_TAILSCALE_PKGS to a directory holding
// the same files (stable.json for the index); the signatures are checked against the same roots all the same.

/** Tailscale's distsign root keys (raw Ed25519, base64), pinned. */
export const tailscaleRoots = ['Psrabv2YNiEDhPlnLVSMtB5EKACm7zxvKxfvYD4i7X8=', 'ZjjKhUHBtLNRSO1dhOTjrXJGJ8lDe1594WM2XDuheVQ='];
/**
 * The oldest client this station drives (D6: updates are manual, below this one is required): the version the spike
 * verified `up --json`, `status --json`, `serve --bg` and `serve status --json` with (plan §1).
 */
export const minimumTailscaleVersion = '1.104.7';
export const pkgsOrigin = 'https://pkgs.tailscale.com';
const versionPattern = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/;
const scratchPrefix = '.pf-ts-';
const maxIndexBytes = 256 * 1024;
const maxBundleBytes = 64 * 1024;
const maxSmallBytes = 1024;
const maxTarballBytes = 200 * 1024 * 1024;
const pkgs: Origin = { host: 'pkgs.tailscale.com', name: 'pkgs.tailscale.com', size: bytes => `${bytes} 字节` };

export type InstallTimeouts = { indexMs: number; fileMs: number; downloadMs: number; stallMs: number; extractMs: number; probeMs: number };
export const defaultInstallTimeouts: InstallTimeouts = {
  indexMs: 60_000, fileMs: 60_000, downloadMs: 30 * 60_000, stallMs: 120_000, extractMs: 120_000, probeMs: 30_000,
};
export type InstallStep = 'resolve' | 'download' | 'verify' | 'extract' | 'check';
/** What an install reports while it runs (the page's progress). */
export type InstallProgress = { step: InstallStep; version?: string; received?: number; total?: number };
/** The route's fixed reason codes for a failed install, a StepFailure's reason (host-remote.ts). */
export type InstallReason = 'download-failed' | 'verify-failed' | 'install-failed';

export function validVersion(value: unknown): value is string {
  return typeof value === 'string' && versionPattern.test(value);
}

/**
 * CLI output for a failure's detail: ANSI escapes gone, HOME shortened, anything secret-like masked (a Tailscale
 * key, a URL's credentials, a login or registration link's id), its last 40 lines.
 */
export function cleanOutput(text: string, home = ''): string {
  return redactedTail(text, tailscaleMasks, [[home, '~']]);
}
const tailscaleMasks = [
  [/\btskey-[A-Za-z0-9_-]{4,}/g, 'tskey-***'], urlCredentials, [/(\/(?:a|register|f\/[a-z-]+)\/)[A-Za-z0-9_-]{6,}/g, '$1***'],
  [/(\bBearer|\bBasic|\bauthkey|\bauth-key)([\s:=]+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1$2***'],
] as const;

export type TailscalePaths = {
  root: string; bin: string; current: string; socket: string; remote: string; station: string; state: string;
};
/** <state>/tailscale and what lies in it (plan §4.5). */
export function tailscalePaths(state: string): TailscalePaths {
  const root = join(state, 'tailscale');
  return { root, bin: join(root, 'bin'), current: join(root, 'current'), socket: join(root, 'tailscaled.sock'),
    remote: join(root, 'remote.json'), station: join(root, 'station.json'), state: join(root, 'state') };
}

/** A small regular file (no symlink), as text; undefined when absent, too large or not a file. */
export function readSmallFile(path: string, limit: number): string | undefined {
  const file = readStateFile(path, limit);
  try { return file.kind === 'file' ? new TextDecoder('utf-8', { fatal: true }).decode(file.bytes) : undefined; } catch { return; }
}

/** The installed version `current` names, when its two binaries are there as regular files. */
export function installedVersion(state: string): string | undefined {
  const paths = tailscalePaths(state);
  const version = readSmallFile(paths.current, 64)?.trim();
  if (!validVersion(version)) return;
  try {
    for (const name of ['tailscale', 'tailscaled']) if (!lstatSync(join(paths.bin, version, name)).isFile()) return;
  } catch { return; }
  return version;
}

/** The CLI of the installed version (never on PATH). */
export function tailscaleBinary(state: string, version: string): string {
  return join(tailscalePaths(state).bin, version, 'tailscale');
}

/** Replaces `current` with one rename: the launcher reads it at every start and restart. */
export async function writeCurrent(state: string, version: string): Promise<void> {
  writeFileAtomic(tailscalePaths(state).current, `${version}\n`);
}

/** Removes every version directory but `keep` (current, the one before it, the one the launcher runs). */
export async function pruneVersions(state: string, keep: Iterable<string | undefined>): Promise<void> {
  const kept = new Set([...keep].filter(validVersion));
  const { bin } = tailscalePaths(state);
  let names: string[];
  try { names = readdirSync(bin); } catch { return; }
  for (const name of names) {
    if (validVersion(name) && !kept.has(name)) await rm(join(bin, name), { recursive: true, force: true }).catch(() => {});
  }
}

/** A station that died during an install left its scratch directory behind. */
export function reapInstallLeftovers(state: string): void {
  const { bin } = tailscalePaths(state);
  try {
    for (const name of readdirSync(bin)) if (name.startsWith(scratchPrefix)) rmSync(join(bin, name), { recursive: true, force: true });
  } catch { /* no bin yet */ }
}

/**
 * The fetch the install uses: pkgs.tailscale.com, or (PF_STATION_TAILSCALE_PKGS, tests only) a directory with the same
 * files — `stable.json` for the index, `distsign.pub(.sig)`, `<tarball>(.sha256|.sig)`.
 */
export function pkgsRequest(env: NodeJS.ProcessEnv = process.env): typeof fetch {
  const mirror = env.PF_STATION_TAILSCALE_PKGS;
  if (!mirror) return fetch;
  if (!isAbsolute(mirror)) throw new Error('PF_STATION_TAILSCALE_PKGS must be an absolute directory.');
  return (async (input: string | URL | Request, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    const url = new URL(String(input instanceof Request ? input.url : input));
    const name = url.pathname === '/stable/' && url.search === '?mode=json' ? 'stable.json'
      : /^\/(?:stable\/)?([A-Za-z0-9_.-]+)$/.exec(url.pathname)?.[1];
    if (url.origin !== pkgsOrigin || !name || name.startsWith('.')) return new Response('Not Found', { status: 404 });
    let body: Buffer;
    try { body = await readFile(join(mirror, name), { signal: init?.signal ?? undefined }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Response('Not Found', { status: 404 });
      throw error;
    }
    return new Response(new Uint8Array(body), { headers: { 'content-length': String(body.length) } });
  }) as typeof fetch;
}

function rawKey(raw: Buffer): KeyObject {
  if (raw.length !== 32) throw new Error('bad key length');
  return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') }, format: 'jwk' });
}

/** The Ed25519 keys of every `-----BEGIN <type>-----` block; anything else in the bundle is refused. */
export function pemKeys(text: string, type: string): KeyObject[] {
  const keys: KeyObject[] = [];
  for (const match of text.matchAll(/-----BEGIN ([A-Z ]+)-----\s*([A-Za-z0-9+/=\s]+?)\s*-----END \1-----/g)) {
    if (match[1] !== type) throw new Error(`unexpected PEM type ${match[1]}`);
    keys.push(rawKey(Buffer.from(match[2].replace(/\s/g, ''), 'base64')));
  }
  if (!keys.length) throw new Error('no keys');
  return keys;
}

const verifyAny = (keys: KeyObject[], message: Buffer, signature: Buffer) => keys.some(key => {
  try { return verify(null, message, key, signature); } catch { return false; }
});

export type InstallOptions = {
  state: string;
  signal: AbortSignal;
  progress: (update: Partial<InstallProgress>) => void;
  request?: typeof fetch;
  /** Root keys (raw Ed25519, base64); tests sign their own release. */
  roots?: string[];
  timeouts?: Partial<InstallTimeouts>;
  platform?: string;
  arch?: string;
  home?: string;
  /** The release to install when the caller already read the index (an update compares first). */
  release?: TailscaleRelease;
};

export type TailscaleRelease = { version: string; file: string; arch: string };

/** The newest stable release for this machine, from the index. */
export async function latestRelease({ request = fetch, signal, timeouts: overrides = {}, platform = process.platform,
  arch: nodeArch = process.arch }: Pick<InstallOptions, 'request' | 'timeouts' | 'platform' | 'arch'> & { signal: AbortSignal }): Promise<TailscaleRelease> {
  const timeouts = { ...defaultInstallTimeouts, ...overrides };
  const arch = linuxArch(platform, nodeArch);
  if (!arch) fail('install-failed', `此主机平台（${platform}/${nodeArch}）没有可安装的 Tailscale。`);
  const url = `${pkgsOrigin}/stable/?mode=json`;
  const text = (await fetchBytes(request, url, pkgs, '读取 Tailscale 的版本索引', maxIndexBytes, timeouts.indexMs, signal)).toString('utf8');
  let index: Record<string, unknown> | undefined;
  try { index = JSON.parse(text) as Record<string, unknown>; } catch { index = undefined; }
  const version = index?.TarballsVersion;
  const file = (index?.Tarballs as Record<string, unknown> | undefined)?.[arch];
  if (!validVersion(version) || file !== `tailscale_${version}_${arch}.tgz`) {
    fail('download-failed', 'Tailscale 的版本索引不是预期的格式，已拒绝安装。', `地址：${url}`);
  }
  return { version, file, arch };
}

/**
 * Installs the newest stable client into <state>/tailscale/bin/<version>/ and answers its version; `current` is left to
 * the caller (an update writes it only once it is ready to restart). The two binaries move into place with one rename.
 */
export async function installTailscale({ state, signal, progress, request = fetch, roots = tailscaleRoots,
  timeouts: overrides = {}, platform = process.platform, arch: nodeArch = process.arch, home = '', release }: InstallOptions): Promise<string> {
  const timeouts = { ...defaultInstallTimeouts, ...overrides };
  const paths = tailscalePaths(state);
  progress({ step: 'resolve' });
  const { version, file, arch } = release ?? await latestRelease({ request, signal, timeouts, platform, arch: nodeArch });
  progress({ step: 'download', version, received: 0 });
  // The signing keys first: a bundle no pinned root signed stops the install before the tarball is fetched.
  const bundle = await fetchBytes(request, `${pkgsOrigin}/distsign.pub`, pkgs, '下载 Tailscale 的签名公钥', maxBundleBytes, timeouts.fileMs, signal);
  const bundleSig = await fetchBytes(request, `${pkgsOrigin}/distsign.pub.sig`, pkgs, '下载签名公钥的签名', maxSmallBytes, timeouts.fileMs, signal);
  let signing: KeyObject[];
  try {
    if (!verifyAny(roots.map(root => rawKey(Buffer.from(root, 'base64'))), bundle, bundleSig)) throw new Error('not signed by a pinned root');
    signing = pemKeys(bundle.toString('utf8'), 'SIGNING PUBLIC KEY');
  } catch (error) {
    fail('verify-failed', 'Tailscale 的签名公钥没有通过根密钥校验，已拒绝安装。', `地址：${pkgsOrigin}/distsign.pub\n错误：${messageOf(error)}`);
  }
  const published = (await fetchBytes(request, `${pkgsOrigin}/stable/${file}.sha256`, pkgs, '下载安装包的校验和', maxSmallBytes, timeouts.fileMs, signal))
    .toString('utf8').trim().split(/\s+/)[0];
  const signature = await fetchBytes(request, `${pkgsOrigin}/stable/${file}.sig`, pkgs, '下载安装包的签名', maxSmallBytes, timeouts.fileMs, signal);
  if (!/^[0-9a-f]{64}$/.test(published)) fail('verify-failed', `${file} 的 .sha256 不是预期的格式，已拒绝安装。`);
  await mkdir(paths.bin, { recursive: true, mode: 0o700 })
    .catch(error => fail('install-failed', `无法创建 Tailscale 的安装目录：${cleanOutput(messageOf(error), home)}`));
  await chmod(paths.root, 0o700).catch(() => {});
  // Inside bin/, so the checked directory moves into place with one rename on the same file system.
  const scratch = await mkdtemp(join(paths.bin, scratchPrefix))
    .catch(error => fail('install-failed', `无法创建临时目录：${cleanOutput(messageOf(error), home)}`));
  try {
    const tarball = join(scratch, file);
    const url = `${pkgsOrigin}/stable/${file}`;
    const { digests, size } = await download(request, url, tarball, { origin: pkgs, name: 'Tailscale', limit: maxTarballBytes,
      downloadMs: timeouts.downloadMs, stallMs: timeouts.stallMs, signal, hashes: ['sha256', 'blake2s256'],
      progress: (received, total) => progress({ received, ...(total ? { total } : {}) }) });
    const sha256 = digests.sha256.toString('hex');
    progress({ step: 'verify' });
    if (sha256 !== published) {
      fail('verify-failed', `${file} 与 Tailscale 公布的 sha256 不一致，已拒绝安装。`, `地址：${url}\n期望 sha256：${published}\n实际 sha256：${sha256}`);
    }
    const length = Buffer.alloc(8);
    length.writeBigUInt64LE(BigInt(size));
    if (!verifyAny(signing, Buffer.concat([digests.blake2s256, length]), signature)) {
      fail('verify-failed', `${file} 的签名校验没有通过，已拒绝安装。`, `地址：${url}.sig`);
    }
    progress({ step: 'extract' });
    const dir = `tailscale_${version}_${arch}`;
    const extracted = await runFile('tar', ['-xzf', tarball, '-C', scratch, '--no-same-owner', `${dir}/tailscale`, `${dir}/tailscaled`],
      { timeoutMs: timeouts.extractMs, signal, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } });
    signal.throwIfAborted();
    if (extracted.code !== 0) {
      fail('install-failed', `解压 ${file} 失败（退出码 ${extracted.code ?? '无'}）。`,
        cleanOutput(`${extracted.stdout}\n${extracted.stderr}\n${extracted.error ?? ''}`, home).replaceAll(scratch, '<临时目录>'));
    }
    progress({ step: 'check' });
    for (const name of ['tailscale', 'tailscaled']) {
      const binary = join(scratch, dir, name);
      if (!(await lstat(binary).catch(() => undefined))?.isFile()) fail('install-failed', `${file} 里没有 ${dir}/${name}。`);
      await chmod(binary, 0o755);
      const checked = await runFile(binary, name === 'tailscale' ? ['version'] : ['--version'],
        { timeoutMs: timeouts.probeMs, signal, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', HOME: '/nonexistent' } });
      signal.throwIfAborted();
      const reported = checked.stdout.split('\n')[0]?.trim();
      if (reported !== version) {
        fail('install-failed', reported && validVersion(reported) ? `下载的 ${name} 报告版本 ${reported}，不是 ${version}，已拒绝安装。`
          : `下载的 ${name} 不能运行。`, cleanOutput(`${checked.stdout}\n${checked.stderr}\n${checked.error ?? ''}`, home));
      }
    }
    await rm(tarball, { force: true });
    const target = join(paths.bin, version);
    await placeDirectory(join(scratch, dir), target, join(scratch, 'replaced'))
      .catch(error => fail('install-failed', `无法放置 Tailscale ${version}：${cleanOutput(messageOf(error), home)}`));
    console.warn(`[remote] 已安装 Tailscale ${version}（<state>/tailscale/bin/${version}）。`);
    return version;
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Moves the checked directory `from` to `target` with one rename. The same version again (a repair): the old directory
 * goes to `aside` first (a running tailscaled keeps its inode) and comes back if the new one cannot take its place.
 */
export async function placeDirectory(from: string, target: string, aside: string,
  move: (from: string, to: string) => Promise<void> = rename): Promise<void> {
  const replacing = Boolean(await lstat(target).catch(() => undefined));
  if (replacing) await move(target, aside);
  try { await move(from, target); }
  catch (error) {
    if (replacing) await move(aside, target).catch(() => {});
    throw error;
  }
}
