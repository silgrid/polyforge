import { join } from 'node:path';
import { isFilesAddress, isPageBlob } from './workstation-url.ts';

const hostDownloadPath = /^\/api\/sessions\/[A-Za-z0-9_-]{1,128}\/file-download$/;
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml']);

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

export interface HostDownload {
  getFilename(): string;
  getSavePath(): string;
  getReceivedBytes(): number;
  getTotalBytes(): number;
  setSaveDialogOptions(options: { title?: string; defaultPath?: string }): void;
  on(event: 'updated', listener: () => void): unknown;
  once(event: 'done', listener: (event: unknown, state: 'completed' | 'cancelled' | 'interrupted') => void): unknown;
}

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
