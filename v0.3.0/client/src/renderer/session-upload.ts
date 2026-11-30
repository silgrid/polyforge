const maxFileBytes = 10 * 1024 * 1024;
const attachmentPath = /^\.polyforge-attachments\/[\p{L}\p{M}\p{N}._-]{1,260}$/u;
// A sent message names each uploaded file as `@.polyforge-attachments/<uuid>-<sanitized name>`.
const attachmentReference = /(^|\s)@(\.polyforge-attachments\/[\p{L}\p{M}\p{N}._-]{1,260})(?=\s|$)/gu;
const uploadPrefix = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}-/;

/** Store a file in the session's working directory and return its relative path. */
export async function uploadSessionFile(sessionId: string, file: File): Promise<string> {
  if (file.size > maxFileBytes) throw new Error(`「${file.name}」超过 10 MiB。`);
  const query = new URLSearchParams({ name: file.name });
  const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/uploads?${query}`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: file,
    credentials: 'same-origin',
    redirect: 'error',
    signal: AbortSignal.timeout(60_000),
  });
  const body: unknown = await response.json().catch(() => null);
  const result = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  if (!response.ok) throw new Error(typeof result.error === 'string' ? result.error : '工作站未确认文件上传。');
  if (typeof result.path !== 'string' || !attachmentPath.test(result.path)) {
    throw new Error('工作站未返回可用的文件引用。');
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

export type FilePreview = { text: string; truncated: boolean };

/** Read the workstation's UTF-8 preview of a file under the session's working directory. */
export async function previewSessionFile(sessionId: string, path: string, signal: AbortSignal): Promise<FilePreview> {
  const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/file-preview?${new URLSearchParams({ path })}`, {
    credentials: 'same-origin', redirect: 'error', signal,
  });
  const body: unknown = await response.json().catch(() => null);
  const result = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  if (response.status === 415) throw new Error('此附件不是 UTF-8 文本，无法预览。');
  if (response.status === 404) throw new Error('工作目录中已找不到此附件。');
  if (!response.ok || typeof result.text !== 'string' || typeof result.truncated !== 'boolean') {
    throw new Error(typeof result.error === 'string' ? result.error : '工作站未返回附件预览。');
  }
  return { text: result.text, truncated: result.truncated };
}
