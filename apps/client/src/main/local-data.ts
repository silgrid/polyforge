// The local workstation's data as files on the Mac: read-only workspace folders through Kiri's ~/Kiri Finder mount,
// and an export of both data volumes to one archive. Node only: the Electron side lives in local-ipc.ts.
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { access, chmod, lstat, realpath, rename, rm, stat } from 'node:fs/promises';
import { isAbsolute, join, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { LocalExportPhase, LocalExportResult } from '../shared/local-workstation-bridge.ts';
import { LOCAL_CONTAINER } from '../shared/migration-copy.ts';

/** Runs `docker --context kiri ARGS` and resolves its trimmed stdout. */
export type Docker = (args: string[], options?: { signal?: AbortSignal; timeout?: number }) => Promise<string>;

export const LOCAL_EXPORT_BUSY = '本机正在启动、更新、导出或停止，请稍后再试。';
const platform = 'linux/arm64';
const targets = { state: '/var/lib/polyforge/station', workspace: '/workspace' } as const;
// workstation/kiri/start.mjs mounts these two named volumes, in its container of this fixed name.
const volumeNames = { state: 'polyforge-kiri-state', workspace: 'polyforge-kiri-workspace' } as const;
const containerName = LOCAL_CONTAINER;
const containerNames = /^\/([A-Za-z0-9][A-Za-z0-9_.-]{0,127})$/;
const inspectFormat = '[{{json .Name}},{{json .Image}},{{json .State.Running}},{{json .State.Paused}},{{json .Mounts}}]';
const exportLabel = 'io.polyforge.kiri.export';
const copyTimeoutMs = 60 * 60_000;

type LocalContainer = { name: string; image: string; paused: boolean; volumes: Record<keyof typeof targets, string> };

/** The running local container's name (without the leading slash), image, pause state and its two data volumes. */
export async function inspectLocal(docker: Docker, id: string, signal?: AbortSignal): Promise<LocalContainer> {
  const [name, image, running, paused, mounts] = JSON.parse(await docker(['container', 'inspect', '--format', inspectFormat, id], { signal }));
  const match = typeof name === 'string' ? containerNames.exec(name) : null;
  if (!match || typeof image !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(image) || running !== true ||
      typeof paused !== 'boolean' || !Array.isArray(mounts)) throw new Error('Unexpected local container.');
  const volume = (key: keyof typeof targets) => {
    const found = mounts.filter(mount => mount?.Destination === targets[key]);
    if (found.length !== 1 || found[0].Type !== 'volume' || found[0].Name !== volumeNames[key]) {
      throw new Error('Unexpected local container volume.');
    }
    return volumeNames[key];
  };
  return { name: match[1], image, paused, volumes: { state: volume('state'), workspace: volume('workspace') } };
}

/** A workspace name the page may ask to reveal: one path segment of at most 64 characters, or null for the root. */
export function workspaceName(name: unknown): name is string | null {
  return name === null || (typeof name === 'string' && name.length > 0 && name.length <= 64 && name !== '.' &&
    name !== '..' && !/[/\u0000-\u001f\u007f]/.test(name));
}

/**
 * The folder Kiri shows for a workspace of the running container: `<home>/Kiri/<container>/workspace[/<name>]`, if it
 * is a directory (not a link). Undefined when Kiri's Finder mount is off, the container is not running or the
 * workspace is missing.
 */
export async function workspaceFolder(home: string, name: string | null) {
  if (!workspaceName(name)) return undefined;
  const root = join(home, 'Kiri', containerName, 'workspace');
  const folder = name === null ? root : join(root, name);
  return (await lstat(folder).catch(() => undefined))?.isDirectory() ? folder : undefined;
}

/**
 * Checks the folder an export writes to. Kiri bind-mounts only Mac folders (the home folder and external disks qualify),
 * and `--mount` parses its value as CSV, so commas, double quotes and line breaks cannot appear in the path.
 */
export async function exportFolder(folder: unknown, home: string): Promise<{ dir: string } | { message: string }> {
  let dir: string;
  try {
    if (typeof folder !== 'string' || !isAbsolute(folder)) throw new Error();
    dir = await realpath(folder);
  } catch { return { message: '无法打开所选文件夹。' }; }
  const root = await realpath(home).catch(() => home);
  if (dir !== root && !dir.startsWith(root + sep) && !dir.startsWith('/Volumes/')) {
    return { message: '请选择个人文件夹或外接磁盘里的文件夹。' };
  }
  if (/[,"\u0000-\u001f\u007f]/.test(dir)) return { message: '文件夹路径不能包含逗号、双引号或换行，请换一个文件夹。' };
  try {
    if (!(await lstat(dir)).isDirectory()) throw new Error();
    await access(dir, constants.W_OK);
  } catch { return { message: '无法写入所选文件夹。' }; }
  return { dir };
}

/** `polyforge-backup-20261201T074512Z.tar.gz` for 2026-12-01 07:45:12 UTC. */
export function backupName(now: Date) {
  return `polyforge-backup-${now.toISOString().replace(/\.\d+Z$/, 'Z').replace(/[-:]/g, '')}.tar.gz`;
}

// The helper writes the archive under a temporary name next to the target. `check` only proves Kiri can create a file
// there (macOS may ask whether Kiri may use the folder) before the host pauses; `copy` writes the archive and reads it
// back. Sockets are skipped (tar only warns about them); any other tar or gzip error fails the export. The built-in
// AIHub's snapshots (state/aihub/snapshots: copies the host keeps for its own Bundle switches) stay out of the
// archive, anchored so a workspace path of the same name stays in; the hub's data and quarantine go in. So does
// tailscaled's state directory (state/tailscale/state: the node and machine keys of 对外访问): an import on another
// machine would clone this host's tailnet identity; there 对外访问 asks for a new login instead (needs-reauth). The
// container engine's directory (state/containers: its downloaded binaries, its switch, and the images, layers, containers
// and volumes it keeps — root's, possibly large) stays out too: an import starts with 容器引擎 off, and switching it
// on downloads the engine again; what a container kept in a volume is not in the backup.
const helperScript = String.raw`
export LC_ALL=C TZ=UTC
unset TAR_OPTIONS POSIXLY_CORRECT GZIP
umask 077
target="/to/$2"
if [ "$1" = check ]; then
  : > "$target"
  rm -f -- "$target"
  exit 0
fi
tar --create --gzip --file="$target" --directory=/from --numeric-owner --one-file-system --sort=name \
  --anchored --exclude=state/aihub/snapshots --exclude=state/tailscale/state --exclude=state/containers state workspace 2>/dev/null
gzip --test "$target"
`;

function helperArgs(name: string, nonce: string, container: LocalContainer, dir: string, action: 'check' | 'copy', file: string) {
  return ['run', '--rm', '--name', name, '--label', `${exportLabel}=${nonce}`, '--platform', platform, '--pull', 'never',
    '--network', 'none', '--user', '0:0', '--entrypoint', '/usr/bin/timeout',
    '--mount', `type=volume,src=${container.volumes.state},dst=/from/state,readonly`,
    '--mount', `type=volume,src=${container.volumes.workspace},dst=/from/workspace,readonly`,
    '--mount', `type=bind,src=${dir},dst=/to`,
    container.image, '--kill-after=10s', `${copyTimeoutMs / 1000}s`, '/bin/bash', '-euc', helperScript, 'kiri-export', action, file];
}

async function isPaused(docker: Docker, id: string) {
  return JSON.parse(await docker(['container', 'inspect', '--format', '{{json .State.Paused}}', id])) === true;
}

/** Unpauses the container unless it already runs; resolves whether it is confirmed running. Never aborted. */
async function resume(docker: Docker, id: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (!await isPaused(docker, id)) return true;
      await docker(['unpause', id]);
    } catch { /* Checked again below. */ }
    await delay(attempt * 500);
  }
  try { return !await isPaused(docker, id); }
  catch { return false; }
}

type ExportOptions = {
  docker: Docker;
  /** The running local container's full ID. */
  id: string;
  folder: string;
  home: string;
  phase: (phase: LocalExportPhase) => void;
  signal: AbortSignal;
  now?: Date;
};

/**
 * Exports the running container's two data volumes to `<folder>/polyforge-backup-<UTC time>.tar.gz` (0600; top-level
 * `state/` and `workspace/`). A one-off helper of the same image, without network, reads both volumes read-only and
 * writes through a bind mount of the folder. The host is paused while it copies, so the archive is consistent, and is
 * always unpaused afterwards; a failed or cancelled export leaves no file behind.
 */
export async function exportVolumes({ docker, id, folder, home, phase, signal, now = new Date() }: ExportOptions): Promise<LocalExportResult> {
  phase('preparing');
  const target = await exportFolder(folder, home);
  if ('message' in target) return { ok: false, message: target.message };
  const file = backupName(now);
  const final = join(target.dir, file);
  const temp = join(target.dir, `.${file}.partial`);
  const nonce = randomBytes(16).toString('hex');
  const helper = `polyforge-kiri-export-${nonce}`;
  let container: LocalContainer;
  try {
    container = await inspectLocal(docker, id, signal);
  } catch {
    return { ok: false, message: signal.aborted ? '导出已取消。' : '无法读取本机状态，未导出数据。' };
  }
  if (container.paused) return { ok: false, message: LOCAL_EXPORT_BUSY };
  for (const path of [final, temp]) {
    if (await lstat(path).catch(() => undefined)) return { ok: false, message: '所选文件夹里已有同名文件，请稍后再试。' };
  }
  try {
    await docker(helperArgs(helper, nonce, container, target.dir, 'check', `.${file}.partial`), { signal, timeout: 120_000 });
  } catch {
    await docker(['container', 'rm', '--force', helper]).catch(() => {});
    await rm(temp, { force: true }).catch(() => {});
    return { ok: false, message: signal.aborted ? '导出已取消。' : '无法在所选文件夹中写入备份，未导出数据。' };
  }

  let failure: string | undefined;
  phase('pausing');
  try {
    if (await docker(['pause', id], { signal }) !== id) throw new Error('Pause was not acknowledged.');
  } catch {
    failure = signal.aborted ? '导出已取消。' : '无法暂停本机，未导出数据。';
  }
  if (!failure) {
    phase('copying');
    try {
      await docker(helperArgs(helper, nonce, container, target.dir, 'copy', `.${file}.partial`), { signal, timeout: copyTimeoutMs + 30_000 });
      if (!(await lstat(temp)).isFile()) throw new Error('The helper did not write a file.');
    } catch {
      // A killed CLI may leave the helper running; remove it before its file.
      await docker(['container', 'rm', '--force', helper]).catch(() => {});
      await rm(temp, { force: true }).catch(() => {});
      failure = signal.aborted ? '导出已取消，未完成的文件已删除。' : '导出失败，未完成的文件已删除。请检查所选位置的剩余空间后重试。';
    }
  }
  phase('resuming');
  const resumed = await resume(docker, id);
  const stuck = '本机未能恢复运行，请退出并重新打开 Polyforge。';
  if (failure) return { ok: false, message: resumed ? failure : `${failure}${stuck}` };

  try {
    await chmod(temp, 0o600);
    if (await lstat(final).catch(() => undefined)) throw new Error('The backup name is taken.');
    await rename(temp, final);
    const { size } = await stat(final);
    if (!resumed) return { ok: false, message: `备份已保存到 ${final}，但${stuck}` };
    phase('done');
    return { ok: true, file: final, bytes: size };
  } catch {
    await rm(temp, { force: true }).catch(() => {});
    return { ok: false, message: `无法保存备份文件，未完成的文件已删除。${resumed ? '' : stuck}` };
  }
}
