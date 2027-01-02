import { useCallback, useRef, useState } from 'react';
import { errorText } from '@polyforge/contract';
import { downloadSessionFile } from '../kit/file-download.ts';

export type DownloadFile = { id: string; path: string };
export type DownloadNote = { text: string; failed: boolean; serial: number };

export function useFileDownload() {
  const [downloading, setDownloading] = useState<ReadonlySet<string>>(() => new Set());
  const [downloadNote, setDownloadNote] = useState<DownloadNote>();
  const active = useRef(new Set<string>());

  const clearDownloadNote = useCallback(() => {
    setDownloadNote(undefined);
  }, []);

  const download = useCallback(async (file: DownloadFile, path: string) => {
    if (active.current.has(path)) return;
    const name = path.split('/').at(-1) ?? path;
    const note = (text: string, failed: boolean) => {
      setDownloadNote(last => ({ text, failed, serial: (last?.serial ?? 0) + 1 }));
    };
    active.current.add(path);
    setDownloading(new Set(active.current));
    setDownloadNote(undefined);
    try {
      const saved = await downloadSessionFile(file.id, file.path);
      if (saved.ok && saved.via === 'browser') note(`已开始下载 ${name}。`, false);
    } catch (error) {
      note(`无法下载 ${name}：${errorText(error)}`, true);
    } finally {
      active.current.delete(path);
      setDownloading(new Set(active.current));
    }
  }, []);

  return { downloading, downloadNote, download, clearDownloadNote };
}
