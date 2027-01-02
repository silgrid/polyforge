import { useRef, useSyncExternalStore } from 'react';
import { errorText } from '@polyforge/contract';
import { downloadSessionFile } from '../kit/file-download.ts';
import type { SaveOutcome } from '../kit/save-file.ts';

export type DownloadFile = { id: string; path: string };
export type DownloadNotice = { text: string; serial: number };
export type DownloadFailure = { path: string; text: string; serial: number };
export type DownloadSender = (sessionId: string, path: string) => Promise<SaveOutcome>;
export type DownloadSnapshot = {
  downloading: ReadonlySet<string>;
  downloadNotice?: DownloadNotice;
  downloadFailure?: DownloadFailure;
};

export function createFileDownload(send: DownloadSender = downloadSessionFile) {
  const active = new Set<string>();
  const listeners = new Set<() => void>();
  let noticeSerial = 0;
  let failureSerial = 0;
  let snapshot: DownloadSnapshot = { downloading: new Set() };

  const emit = (patch: Partial<DownloadSnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) listener();
  };

  const clearDownloadFailure = () => {
    if (snapshot.downloadFailure) emit({ downloadFailure: undefined });
  };

  const download = async (file: DownloadFile, path: string) => {
    if (active.has(path)) return;
    const name = path.split('/').at(-1) ?? path;
    active.add(path);
    emit({
      downloading: new Set(active),
      downloadFailure: snapshot.downloadFailure?.path === path ? undefined : snapshot.downloadFailure,
    });
    try {
      const saved = await send(file.id, file.path);
      if (saved.ok && saved.via === 'browser') {
        emit({ downloadNotice: { text: `已开始下载 ${name}。`, serial: ++noticeSerial } });
      }
    } catch (error) {
      emit({ downloadFailure: { path, text: `无法下载 ${name}：${errorText(error)}`, serial: ++failureSerial } });
    } finally {
      active.delete(path);
      emit({ downloading: new Set(active) });
    }
  };

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => snapshot,
    download,
    clearDownloadFailure,
  };
}

export function useFileDownload() {
  const store = useRef<ReturnType<typeof createFileDownload>>(undefined);
  if (!store.current) store.current = createFileDownload();
  const state = useSyncExternalStore(store.current.subscribe, store.current.getSnapshot, store.current.getSnapshot);
  return {
    downloading: state.downloading,
    downloadNotice: state.downloadNotice,
    downloadFailure: state.downloadFailure,
    download: store.current.download,
    clearDownloadFailure: store.current.clearDownloadFailure,
  };
}
