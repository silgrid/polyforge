import { createContext, useContext } from 'react';
import { probeFile } from './file-download.ts';
import { fetchWithLogin } from './host-login.ts';

export type FilesWorkspace = { id: string; name: string; path: string };

export type OpenInFilesRequest = {
  sessionId: string;
  path: string;
  workspace?: FilesWorkspace;
  line?: number;
  column?: number;
};

export type OpenInFilesFailure = 'no-session' | 'outside' | 'invalid' | 'missing' | 'forbidden' | 'unavailable';

export type OpenInFilesResult =
  | { ok: true; kind: 'file' | 'directory'; path: string }
  | { ok: false; reason: OpenInFilesFailure; message: string };

export type OpenInFiles = (request: OpenInFilesRequest) => Promise<OpenInFilesResult>;

export const OpenInFilesContext = createContext<OpenInFiles | undefined>(undefined);

export function useOpenInFiles(): OpenInFiles | undefined {
  return useContext(OpenInFilesContext);
}

export type FileReveal = { place: string; path: string; kind: 'file' | 'directory'; line?: number; serial: number };

const maxPathDepth = 64;
const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
export const validPathLength = (path: string) => bytes(path) <= 4096;
export const validName = (name: string) => Boolean(name) && bytes(name) <= 255 &&
  !/^[A-Za-z]:|[/\\\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(name);

export function resolveNames(names: readonly string[], root = false): string[] | undefined {
  const result: string[] = [];
  for (const name of names) {
    if (!name || name === '.') continue;
    if (name !== '..') result.push(name);
    else if (result.pop() === undefined && !root) return undefined;
  }
  return result;
}

export function sessionRelativePath(cwd: string, path: string): { path: string } | { reason: 'outside' | 'invalid' } {
  if (!path) return { reason: 'invalid' };
  if (path === '~' || path.startsWith('~/')) return { reason: 'outside' };
  let names: string[] | undefined;
  if (path.startsWith('/')) {
    const absolute = resolveNames(path.split('/'), true) ?? [];
    const base = resolveNames(cwd.split('/'), true) ?? [];
    if (base.some((name, index) => absolute[index] !== name)) return { reason: 'outside' };
    names = absolute.slice(base.length);
  } else {
    names = resolveNames(path.split('/'));
    if (!names) return { reason: 'outside' };
  }
  const relative = names.join('/');
  if (names.length > maxPathDepth || !names.every(validName) || !validPathLength(relative)) {
    return { reason: 'invalid' };
  }
  return { path: relative };
}

export type PathProbe = (sessionId: string, path: string) =>
  Promise<{ kind: 'file' | 'directory' } | { status: number } | { network: true }>;

export const probeSessionPath: PathProbe = async (sessionId, path) => {
  try {
    const status = path ? await probeFile(sessionId, path) : 404;
    if (status === 200) return { kind: 'file' };
    if (status !== 404) return { status };
    const listing = await fetchWithLogin(`/api/sessions/${encodeURIComponent(sessionId)}/files?${new URLSearchParams({ path })}`,
      { credentials: 'same-origin', redirect: 'error', timeoutMs: 30_000 });
    await listing.body?.cancel().catch(() => undefined);
    return listing.ok ? { kind: 'directory' } : { status: listing.status };
  } catch {
    return { network: true };
  }
};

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
