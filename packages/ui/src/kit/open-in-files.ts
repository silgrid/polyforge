// 「在文件浏览器里打开」, provided by the App around the conversations and the side panel: the files panel opens at the path, the
// tree unfolded down to the file, the line scrolled to and marked. Nothing changes on screen until the host confirmed
// the path; a failure only comes back, in words the caller may show.
import { createContext, useContext } from 'react';
import { sessionFileDownloadUrl } from './file-download.ts';
import { fetchWithLogin } from './host-login.ts';

/**
 * A registered workspace other than the session's directory, where the host found a reply's file (file-link.ts). `id`
 * is its place id: what the host's file routes take instead of a session's.
 */
export type FilesWorkspace = { id: string; name: string; path: string };

export type OpenInFilesRequest = {
  /** The session the path came from (the message's), not necessarily the selected pane's. */
  sessionId: string;
  /** Relative to the session's directory (or to `workspace`'s folder), or absolute inside it; without a `:line` or `#L` suffix. */
  path: string;
  /** The files panel shows this workspace's folder, marked as such, while the session stays selected. */
  workspace?: FilesWorkspace;
  /** 1-based; anything but a positive integer counts as none. */
  line?: number;
  /** 1-based; accepted, not shown yet. */
  column?: number;
};

export type OpenInFilesFailure = 'no-session' | 'outside' | 'invalid' | 'missing' | 'forbidden' | 'unavailable';

export type OpenInFilesResult =
  | { ok: true; kind: 'file' | 'directory'; /** Relative to the session's directory; '' is the directory itself. */ path: string }
  | { ok: false; reason: OpenInFilesFailure; message: string };

export type OpenInFiles = (request: OpenInFilesRequest) => Promise<OpenInFilesResult>;

export const OpenInFilesContext = createContext<OpenInFiles | undefined>(undefined);

/** Undefined outside the App, where a path stays text. */
export function useOpenInFiles(): OpenInFiles | undefined {
  return useContext(OpenInFilesContext);
}

/** `place`: the session's id, or the workspace's place id. */
export type FileReveal = { place: string; path: string; kind: 'file' | 'directory'; line?: number; serial: number };

// As the host's (packages/files/src/files.ts requestPath).
const maxPathBytes = 4096;
const maxPathDepth = 64;
const validName = (name: string) => Boolean(name) && new TextEncoder().encode(name).byteLength <= 255 &&
  !/^[A-Za-z]:|[/\\\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(name);

/** Resolves `.` and `..` in `/`-separated names; undefined when a `..` climbs above the start, unless `root` keeps it there. */
function resolveNames(names: readonly string[], root = false): string[] | undefined {
  const result: string[] = [];
  for (const name of names) {
    if (!name || name === '.') continue;
    if (name !== '..') result.push(name);
    else if (result.pop() === undefined && !root) return undefined;
  }
  return result;
}

/**
 * `path` relative to the session directory `cwd`, as the host's file routes take it: `./`, doubled `/`, `.` and a `..`
 * that stays inside are resolved; an absolute path must be `cwd` or below it. `~` is the home directory, not `cwd`.
 */
export function sessionRelativePath(cwd: string, path: string): { path: string } | { reason: 'outside' | 'invalid' } {
  if (!path) return { reason: 'invalid' };
  if (path === '~' || path.startsWith('~/')) return { reason: 'outside' };
  let names: string[] | undefined;
  if (path.startsWith('/')) {
    // As POSIX: `..` at the root stays at the root.
    const absolute = resolveNames(path.split('/'), true) ?? [];
    const base = resolveNames(cwd.split('/'), true) ?? [];
    if (base.some((name, index) => absolute[index] !== name)) return { reason: 'outside' };
    names = absolute.slice(base.length);
  } else {
    names = resolveNames(path.split('/'));
    if (!names) return { reason: 'outside' };
  }
  const relative = names.join('/');
  if (names.length > maxPathDepth || !names.every(validName) || new TextEncoder().encode(relative).byteLength > maxPathBytes) {
    return { reason: 'invalid' };
  }
  return { path: relative };
}

/** `sessionId`: or a workspace's place id. */
export type PathProbe = (sessionId: string, path: string) =>
  Promise<{ kind: 'file' | 'directory' } | { status: number } | { network: true }>;

/**
 * A one-byte read of the download route (with the page's renewal of a lost login, as 「下载」 does) tells a regular file;
 * its 404 — missing, or not a regular file — then a listing tells a directory.
 */
export const probeSessionPath: PathProbe = async (sessionId, path) => {
  const init = { credentials: 'same-origin', redirect: 'error', timeoutMs: 30_000 } as const;
  try {
    if (path) {
      const file = await fetchWithLogin(sessionFileDownloadUrl(sessionId, path), { ...init, headers: { range: 'bytes=0-0' } });
      await file.body?.cancel().catch(() => undefined);
      if (file.status === 200 || file.status === 206) return { kind: 'file' };
      if (file.status !== 404) return { status: file.status };
    }
    const listing = await fetchWithLogin(`/api/sessions/${encodeURIComponent(sessionId)}/files?${new URLSearchParams({ path })}`, init);
    await listing.body?.cancel().catch(() => undefined);
    return listing.ok ? { kind: 'directory' } : { status: listing.status };
  } catch {
    return { network: true };
  }
};

/**
 * `status` is the host's answer for `unavailable`, none when unreachable; `workspace` the name of the workspace the
 * path was to open in, when not the session's directory.
 */
export function openInFilesFailure(reason: OpenInFilesFailure, path: string, status?: number, workspace?: string): OpenInFilesResult {
  const where = workspace === undefined ? '会话目录' : `工作空间 ${workspace} `;
  const message = {
    'no-session': `该会话没有在窗格中打开，无法在文件栏中显示 ${path}。`,
    outside: `${path} 不在${where}内。`,
    invalid: `无法识别的文件路径：${path}`,
    missing: `${where}里找不到 ${path}。`,
    forbidden: `无权读取 ${path}。`,
    unavailable: status === undefined ? `无法连接主机，未能打开 ${path}。` : `主机暂时无法读取 ${path}（HTTP ${status}）。`,
  }[reason];
  return { ok: false, reason, message };
}

/** Before anything shows. */
export async function resolveOpenInFiles(request: OpenInFilesRequest, session: { id: string; cwd: string } | undefined,
  probe: PathProbe): Promise<OpenInFilesResult> {
  const { workspace } = request;
  const failure = (reason: OpenInFilesFailure, status?: number) => openInFilesFailure(reason, request.path, status, workspace?.name);
  if (!session) return failure('no-session');
  const place = workspace ? { id: workspace.id, cwd: workspace.path } : session;
  const relative = sessionRelativePath(place.cwd, request.path);
  if ('reason' in relative) return failure(relative.reason);
  const found = await probe(place.id, relative.path);
  if ('kind' in found) return { ok: true, kind: found.kind, path: relative.path };
  if ('network' in found) return failure('unavailable');
  if (found.status === 404) return failure('missing');
  if (found.status === 403) return failure('forbidden');
  if (found.status === 400) return failure('invalid');
  return failure('unavailable', found.status);
}

export const targetLine = (line: unknown) => typeof line === 'number' && Number.isSafeInteger(line) && line > 0 ? line : undefined;
