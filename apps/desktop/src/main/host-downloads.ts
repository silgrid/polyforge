// The host pages' downloads (Electron's will-download on their sessions, index.ts). A host page may download its own
// host's session files — the files panel's 「下载」, GET /api/sessions/<id>/file-download (packages/files/src/files.ts) —
// a file of a workspace's static pages (/files/<workspace>/…, packages/files/src/www.ts), which a 网页 tab or a preview
// window links to, and a file it made itself as a blob of its own origin, of an image type — the image zoom's 「下载」
// (renderer/ImageZoom.tsx) and a session diagram's 「SVG」 (renderer/MarkdownDiagram.tsx) — and nothing else: every
// other download stays refused. An allowed one goes through the system's save panel, opened in the Downloads folder,
// with the window's progress bar (the Dock icon on macOS) while it runs.
import { join } from 'node:path';
import { isFilesAddress, isPageBlob } from './workstation-url.ts';

const hostDownloadPath = /^\/api\/sessions\/[A-Za-z0-9_-]{1,128}\/file-download$/;
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml']);

/**
 * Whether every URL a download went through (redirects included) is one of those downloads of the page's host `origin`:
 * its session file route, a file of its workspaces' static pages, or one blob of the page of an image type (`mime`, the download's own).
 */
export function allowsHostDownload(origin: string, urls: readonly string[], mime?: string): boolean {
  let host: string;
  try { host = new URL(origin).origin; } catch { return false; }
  const type = mime?.split(';')[0].trim().toLowerCase();
  if (urls.length === 1 && isPageBlob(host, urls[0]) && type !== undefined && imageTypes.has(type)) return true;
  return urls.length > 0 && urls.every(url => {
    try {
      if (isFilesAddress(host, url)) return true;
      const target = new URL(url);
      return target.origin === host && !target.username && !target.password && hostDownloadPath.test(target.pathname);
    } catch { return false; }
  });
}

/** The parts of Electron's DownloadItem a saved download uses. */
export interface HostDownload {
  getFilename(): string;
  getSavePath(): string;
  getReceivedBytes(): number;
  getTotalBytes(): number;
  setSaveDialogOptions(options: { title?: string; defaultPath?: string }): void;
  on(event: 'updated', listener: () => void): unknown;
  once(event: 'done', listener: (event: unknown, state: 'completed' | 'cancelled' | 'interrupted') => void): unknown;
}

/**
 * Saves allowed downloads. `downloads` is the Downloads folder; `progress` gets the share done over every download under
 * way (-1 once none runs, 2 — indeterminate — while no size is known); `finished` a completed file's path; `failed` a
 * sentence for a download that broke off. A save panel the user cancels says nothing.
 */
export function createHostDownloads({ downloads, progress, finished, failed }: {
  downloads: () => string;
  progress: (fraction: number) => void;
  finished: (path: string) => void;
  failed: (message: string) => void;
}) {
  const running = new Set<HostDownload>();
  const report = () => {
    let received = 0;
    let total = 0;
    for (const item of running) {
      received += item.getReceivedBytes();
      total += item.getTotalBytes();
    }
    progress(!running.size ? -1 : total > 0 ? Math.min(1, received / total) : 2);
  };
  return {
    save(item: HostDownload) {
      const name = item.getFilename();
      item.setSaveDialogOptions({ title: '下载文件', defaultPath: join(downloads(), name) });
      running.add(item);
      item.on('updated', report);
      item.once('done', (_event, state) => {
        running.delete(item);
        report();
        if (state === 'completed') finished(item.getSavePath());
        else if (state === 'interrupted') failed(`「${name}」没有下载完：连接中断或主机拒绝了下载。请重新下载。`);
      });
    },
  };
}
