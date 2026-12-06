import { lstatSync, readdirSync, readlinkSync, rmSync, symlinkSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
// ~/.local/bin/docker points at docker-pf, a wrapper linkCli writes there (polyforge#323): Kiri's `docker save` writes
// only manifest.json and blobs/sha256/*, so after a save the wrapper completes the archive into an OCI image layout with
// oci-fixup.mjs (copied there too); every other command line goes to Kiri's docker CLI unchanged (exec).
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
/** What linkCli adds beside Kiri's docker CLI: the wrapper ~/.local/bin/docker points at, and the fixup it runs. */
export const wrapperFiles = { docker: 'docker-pf', fixup: 'oci-fixup.mjs' } as const;
/** The fixup (adapters/oci-fixup.mjs; station/adapters/ in the Bundle), copied beside the docker CLI at every link. */
const fixupSource = fileURLToPath(new URL('./adapters/oci-fixup.mjs', import.meta.url));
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

const shellQuote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/**
 * The docker wrapper (POSIX sh): `docker [global options] save …` and `docker [global options] image save …` run Kiri's
 * docker CLI, then oci-fixup.mjs completes the archive — `-o FILE` in place (a failure removes FILE), standard output
 * through temporary files (the whole archive or nothing). An archive that is not Kiri's layout (another engine's save)
 * stays as the CLI wrote it, with one line `未补齐 OCI 布局：<reason>` on stderr and the CLI's exit code. SIGINT and
 * SIGTERM stop the CLI and the fixup at once and leave no temporary file (exit 130 / 143). Any command line it does not
 * read for sure (an unknown option, `--`, two outputs, no image, a terminal on standard output) goes to Kiri's CLI
 * unchanged, as does every other command (exec: exit code, standard streams and signals are the CLI's own). Paths
 * only, no HOME: written with absolute paths by linkCli.
 */
export function dockerWrapper({ docker, node, fixup }: { docker: string; node: string; fixup: string }): string {
  return `#!/bin/sh
# Written by the Polyforge station (container-engine-install.ts, linkCli) at every link; changes here are overwritten.
# docker save / docker image save: Kiri's docker CLI writes manifest.json and blobs/sha256/* only; oci-fixup.mjs adds
# index.json, oci-layout and the OCI manifest (polyforge#323). Everything else is Kiri's docker CLI unchanged.
real=${shellQuote(docker)}
node=${shellQuote(node)}
fixup=${shellQuote(fixup)}
case " $* " in *" save "*) ;; *) exec "$real" "$@" ;; esac
mode=global want= out= outs=0 images=0
for a in "$@"; do
  if [ -n "$want" ]; then
    if [ "$want" = out ]; then out=$a; fi
    want=
    continue
  fi
  case $mode in
  global)
    case $a in
    --config|-c|--context|-H|--host|-l|--log-level|--tlscacert|--tlscert|--tlskey) want=skip ;;
    --config=*|--context=*|--host=*|--log-level=*|--tlscacert=*|--tlscert=*|--tlskey=*|-c?*|-H?*|-l?*) ;;
    -D|--debug|--debug=*|--tls|--tls=*|--tlsverify|--tlsverify=*) ;;
    save) mode=save ;;
    image) mode=image ;;
    *) exec "$real" "$@" ;;
    esac ;;
  image)
    if [ "$a" != save ]; then exec "$real" "$@"; fi
    mode=save ;;
  save)
    case $a in
    -o|--output) want=out outs=$((outs + 1)) ;;
    --output=?*) out=\${a#--output=} outs=$((outs + 1)) ;;
    -o=) exec "$real" "$@" ;;
    -o=?*) out=\${a#-o=} outs=$((outs + 1)) ;;
    -o?*) out=\${a#-o} outs=$((outs + 1)) ;;
    --platform) want=skip ;;
    --platform=?*) ;;
    -*) exec "$real" "$@" ;;
    *) images=$((images + 1)) ;;
    esac ;;
  esac
done
if [ "$mode" != save ] || [ -n "$want" ] || [ "$images" = 0 ] || [ "$outs" -gt 1 ]; then exec "$real" "$@"; fi
# Kiri's CLI and the fixup run in the background and are waited for, so a signal stops them at once; the traps remove
# what this run made, and the exit code says which signal it was (130 SIGINT, 143 SIGTERM).
child=
stop() {
  if [ -n "$child" ]; then kill "$child" 2>/dev/null; wait "$child" 2>/dev/null; fi
  exit "$1"
}
run() {
  "$@" &
  child=$!
  wait "$child"
  rc=$?
  child=
  return "$rc"
}
# oci-fixup.mjs exits 3 when the archive is not Kiri's layout (another engine's save): the CLI's archive stays as it is.
other() { echo "docker save：未补齐 OCI 布局：$(sed -n '1s/^oci-fixup: not completed: //p' "$1")" >&2; }
trap 'stop 130' INT
trap 'stop 143' TERM
if [ "$outs" = 1 ]; then
  case $out in ''|-*) exec "$real" "$@" ;; esac
  tmp="$out.pf-oci-$$"
  err="$out.pf-oci-$$.err"
  trap 'rm -f "$tmp" "$err"' EXIT
  run "$real" "$@" || exit
  rm -f "$tmp"
  run "$node" "$fixup" --quiet "$out" "$tmp" 2>"$err"
  case $? in
  0) if mv -f "$tmp" "$out"; then exit 0; fi ;;
  3) other "$err"; exit 0 ;;
  esac
  cat "$err" >&2
  rm -f "$out"
  echo "docker save：没能把 $out 补齐为 OCI 镜像布局（oci-fixup.mjs，见上一行），已删除 $out" >&2
  exit 1
fi
if [ -t 1 ]; then exec "$real" "$@"; fi
dir=$(mktemp -d) || exit
trap 'rm -rf "$dir"' EXIT
run "$real" "$@" -o "$dir/save.tar" || exit
# The fixup writes the whole completed archive to standard output, or nothing.
run "$node" "$fixup" --quiet "$dir/save.tar" - 2>"$dir/err"
case $? in
0) exit 0 ;;
3) run cat "$dir/save.tar" || exit; other "$dir/err"; exit 0 ;;
esac
cat "$dir/err" >&2
echo "docker save：没能把存档补齐为 OCI 镜像布局（oci-fixup.mjs，见上一行），标准输出上没有写任何内容" >&2
exit 1
`;
}

/** Writes `bytes` at `path` with one rename (a terminal never runs half a file). */
async function placeFile(path: string, bytes: string | Buffer, mode: number): Promise<void> {
  const temp = `${path}.pf-new`;
  await rm(temp, { force: true });
  await writeFile(temp, bytes, { mode });
  await chmod(temp, mode);
  await rename(temp, path);
}

/**
 * Points ~/.local/bin/docker at `version`'s docker wrapper (docker-pf, written there with oci-fixup.mjs first) and
 * ~/.docker/cli-plugins/docker-buildx at its buildx: made where nothing is (unless `create` is false: a station start
 * only refreshes links that are already ours), moved where they are links into <state>/containers/bin/, left alone
 * where the owner put something else. The wrapper and the fixup are rewritten at every link, so a Bundle's newer ones
 * reach the host. Answers which of the two are ours now.
 */
export async function linkCli(state: string, home: string, version: string, { create = true }: { create?: boolean } = {}):
  Promise<{ docker: boolean; buildx: boolean }> {
  const { bin } = enginePaths(state);
  const dir = join(bin, version);
  const links = cliLinks(home);
  const ours = { docker: false, buildx: false };
  for (const [key, link, name] of [['docker', links.docker, wrapperFiles.docker], ['buildx', links.buildx, 'docker-buildx']] as const) {
    const target = join(dir, name);
    let info;
    try { info = lstatSync(link); } catch { info = undefined; }
    if (info ? !(info.isSymbolicLink() && readlinkSync(link).startsWith(`${bin}/`)) : !create) continue;
    if (key === 'docker') {
      await placeFile(join(dir, wrapperFiles.fixup), await readFile(fixupSource), 0o644);
      await placeFile(target, dockerWrapper({ docker: join(dir, 'docker'), node: process.execPath, fixup: join(dir, wrapperFiles.fixup) }), 0o755);
    }
    if (info && readlinkSync(link) === target) { ours[key] = true; continue; }
    await mkdir(join(link, '..'), { recursive: true, mode: 0o755 });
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
