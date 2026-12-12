import { answered, fetchWithLogin, unanswered } from './host-login.ts';
import { hostUnavailableText } from '../shared/pi-web.ts';

const attachmentPath = /^\.polyforge-attachments\/[\p{L}\p{M}\p{N}._-]{1,260}$/u;
// A sent message names each uploaded file as `@.polyforge-attachments/<uuid>-<sanitized name>`.
const attachmentReference = /(^|\s)@(\.polyforge-attachments\/[\p{L}\p{M}\p{N}._-]{1,260})(?=\s|$)/gu;
const uploadPrefix = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}-/;

/** Store a file in the session's working directory and return its relative path (checkAttachmentLimits checks its size). */
export async function uploadSessionFile(sessionId: string, file: File): Promise<string> {
  const query = new URLSearchParams({ name: file.name });
  const response = await fetchWithLogin(`/api/sessions/${encodeURIComponent(sessionId)}/uploads?${query}`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: file,
    credentials: 'same-origin',
    redirect: 'error',
    timeoutMs: 60_000,
  });
  const body: unknown = await response.json().catch(() => null);
  const result = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  if (!response.ok) throw new Error(typeof result.error === 'string' ? result.error : '主机未确认文件上传。');
  if (typeof result.path !== 'string' || !attachmentPath.test(result.path)) {
    throw new Error('主机未返回可用的文件引用。');
  }
  return result.path;
}

export type SentAttachment = { path: string; name: string };

/** Split the upload references out of a sent user message. */
export function sentAttachments(text: string): { text: string; attachments: SentAttachment[] } {
  const attachments: SentAttachment[] = [];
  const rest = text.replace(attachmentReference, (_, space: string, path: string) => {
    attachments.push({ path, name: path.slice(path.indexOf('/') + 1).replace(uploadPrefix, '') });
    return space;
  });
  return attachments.length ? { text: rest.trim(), attachments } : { text, attachments };
}

const fileKinds: Record<string, string> = {
  md: 'Markdown', markdown: 'Markdown', txt: '文本', log: '日志', json: 'JSON', yaml: 'YAML', yml: 'YAML', toml: 'TOML',
  csv: 'CSV', pdf: 'PDF', png: '图片', jpg: '图片', jpeg: '图片', gif: '图片', webp: '图片', svg: 'SVG',
  zip: '压缩包', gz: '压缩包', tgz: '压缩包', html: 'HTML', css: 'CSS', js: 'JavaScript', ts: 'TypeScript', tsx: 'TypeScript',
  py: 'Python', go: 'Go', sh: 'Shell', diff: 'Diff', patch: 'Diff',
};

export function fileKind(name: string) {
  const extension = /\.([\p{L}\p{N}]{1,10})$/u.exec(name)?.[1].toLowerCase();
  return extension ? fileKinds[extension] ?? extension.toUpperCase() : '文件';
}

/** One GET of a session's file route (`path` relative to its working directory): its status and JSON body, {} without one. */
export async function readSessionRoute(sessionId: string, route: 'files' | 'file-preview' | 'file-image' | 'file-search' | 'workspace-search', path: string,
  signal: AbortSignal) {
  let response: Response;
  try {
    response = await fetchWithLogin(`/api/sessions/${encodeURIComponent(sessionId)}/${route}?${new URLSearchParams({ path })}`, {
      credentials: 'same-origin', redirect: 'error', signal,
    });
  } catch (cause) {
    if (signal.aborted) throw cause;
    throw unanswered(cause);
  }
  const body: Record<string, unknown> = await response.json().then(value => value && typeof value === 'object' ? value : {}, () => ({}));
  // A proxy in front of the host that could not reach it answers without the host's reason: no answer either.
  if ((response.status === 502 || response.status === 503 || response.status === 504) && typeof body.error !== 'string') {
    throw unanswered(undefined, hostUnavailableText(response.status));
  }
  answered();
  return { status: response.status, ok: response.ok, body };
}

/** Why a file route refused, in the page's language (the host's own words are English). */
export function sessionRouteFailure(status: number, what: '文件' | '目录'): string {
  if (status === 401) return '主机登录已失效，请重新登录。';
  if (status === 403) return `无权读取此${what}。`;
  if (status === 404) return `${what}不存在。`;
  if (status >= 500) return `主机暂时无法读取${what}（HTTP ${status}），请稍后重试。`;
  return `无法读取${what}（HTTP ${status}）。`;
}

export type FilePreview = { text: string; truncated: boolean };

/** Read the workstation's UTF-8 preview of a file under the session's working directory. */
export async function previewSessionFile(sessionId: string, path: string, signal: AbortSignal): Promise<FilePreview> {
  const { status, ok, body } = await readSessionRoute(sessionId, 'file-preview', path, signal);
  if (status === 415) throw new Error('此附件不是 UTF-8 文本，无法预览。');
  if (status === 404) throw new Error('工作目录中已找不到此附件。');
  if (!ok || typeof body.text !== 'string' || typeof body.truncated !== 'boolean') {
    throw new Error(typeof body.error === 'string' ? body.error : '主机未返回附件预览。');
  }
  return { text: body.text, truncated: body.truncated };
}

/**
 * The files below the session's working directory, relative to it, for the composer's 「@」 menu (the host's file-index
 * route, files.ts indexSessionFiles); `truncated`: the host's cap cut the list short.
 */
export async function readSessionFileIndex(sessionId: string, signal: AbortSignal): Promise<{ files: string[]; truncated: boolean }> {
  const response = await fetchWithLogin(`/api/sessions/${encodeURIComponent(sessionId)}/file-index`, {
    credentials: 'same-origin', redirect: 'error', signal,
  });
  const body: Record<string, unknown> = await response.json().then(value => value && typeof value === 'object' ? value : {}, () => ({}));
  if (!response.ok) throw new Error(sessionRouteFailure(response.status, '目录'));
  const { files, truncated } = body;
  if (!Array.isArray(files) || !files.every(file => typeof file === 'string')) throw new Error('主机返回了无效的文件列表。');
  return { files, truncated: truncated === true };
}
