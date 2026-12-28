// The host's side of the download route: packages/files/src/files.ts.
import { fetchWithLogin } from './host-login.ts';
import { saveFile } from './save-file.ts';
import type { SaveOutcome } from './save-file.ts';
import { sessionRouteFailure } from './session-upload.ts';

export function sessionFileDownloadUrl(sessionId: string, path: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/file-download?${new URLSearchParams({ path })}`;
}

export function downloadFailure(status: number): string {
  if (status === 404) return '文件不存在或已被移走，请刷新文件栏后重试。';
  if (status === 409) return '文件正在被改动，请稍后重试。';
  return sessionRouteFailure(status, '文件');
}

export async function probeFile(sessionId: string, path: string): Promise<number> {
  const response = await fetchWithLogin(sessionFileDownloadUrl(sessionId, path),
    { headers: { range: 'bytes=0-0' }, credentials: 'same-origin', redirect: 'error', timeoutMs: 30_000 });
  await response.body?.cancel().catch(() => undefined);
  return response.status === 206 ? 200 : response.status;
}

/**
 * The probe first turns a refusal into words; a browser's download is
 * then its own: its progress, and a resume by byte range after a dropped connection. Returns 'cancelled' when the share
 * sheet was closed; a refusal throws its words.
 */
export async function downloadSessionFile(sessionId: string, path: string, doc: Document = document): Promise<SaveOutcome> {
  const status = await probeFile(sessionId, path).catch(() => { throw new Error('无法连接主机，下载没有开始。'); });
  if (status !== 200) throw new Error(downloadFailure(status));
  const saved = await saveFile({ url: sessionFileDownloadUrl(sessionId, path) }, path.split('/').at(-1) ?? '', '', { container: doc.body });
  if (!saved.ok && saved.code !== 'cancelled') throw new Error(saved.status ? downloadFailure(saved.status) : saved.message);
  return saved;
}
