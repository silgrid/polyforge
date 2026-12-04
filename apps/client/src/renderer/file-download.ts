// The files panel's 「下载」 (FileExplorer.tsx, FileView.tsx): any file under the session's working directory through the
// host's download route, GET /api/sessions/<id>/file-download?path=… (workstation/service/files.ts).
import { fetchWithLogin } from './host-login.ts';
import { sessionRouteFailure } from './session-upload.ts';

export function sessionFileDownloadUrl(sessionId: string, path: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/file-download?${new URLSearchParams({ path })}`;
}

/** Why the host refused a download, in the page's language. */
export function downloadFailure(status: number): string {
  if (status === 404) return '文件不存在或已被移走，请刷新文件栏后重试。';
  if (status === 409) return '文件正在被改动，请稍后重试。';
  return sessionRouteFailure(status, '文件');
}

/**
 * Hands a session file to the browser's downloads (a phone browser's and a Home Screen web app's too; the Mac app saves
 * it through its own save panel, client/src/main/host-downloads.ts). A one-byte read first — with the page's renewal
 * of a lost login — turns a refusal into words; the download itself is the browser's: its progress, and a resume by
 * byte range after a dropped connection.
 */
export async function downloadSessionFile(sessionId: string, path: string, doc: Document = document): Promise<void> {
  const url = sessionFileDownloadUrl(sessionId, path);
  let response: Response;
  try {
    response = await fetchWithLogin(url, { headers: { range: 'bytes=0-0' }, credentials: 'same-origin', redirect: 'error', timeoutMs: 30_000 });
  } catch {
    throw new Error('无法连接主机，下载没有开始。');
  }
  await response.body?.cancel().catch(() => undefined);
  if (response.status !== 200 && response.status !== 206) throw new Error(downloadFailure(response.status));
  const link = doc.createElement('a');
  link.href = url;
  link.download = path.split('/').at(-1) ?? '';
  link.hidden = true;
  doc.body.append(link);
  try { link.click(); }
  finally { link.remove(); }
}
