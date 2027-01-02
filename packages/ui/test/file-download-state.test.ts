import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as downloadState from '../src/files/file-download-state.ts';
import type { DownloadFile } from '../src/files/file-download-state.ts';
import type { SaveOutcome } from '../src/kit/save-file.ts';

type DownloadSender = (sessionId: string, path: string) => Promise<SaveOutcome>;
type DownloadStore = {
  getSnapshot: () => {
    downloading: ReadonlySet<string>;
    downloadNotice?: { text: string; serial: number };
    downloadFailure?: { path: string; text: string; serial: number };
  };
  download: (file: DownloadFile, path: string) => Promise<void>;
  clearDownloadFailure: () => void;
};

const createFileDownload = (downloadState as { createFileDownload?: (send?: DownloadSender) => DownloadStore }).createFileDownload;

test('an earlier download failure stays until cleared even when a concurrent download succeeds later', async () => {
  assert.ok(createFileDownload, 'createFileDownload must be exported');
  const firstGate = Promise.withResolvers<void>();
  const secondGate = Promise.withResolvers<void>();
  const store = createFileDownload(async (_id, path) => {
    if (path === 'a.txt') {
      await firstGate.promise;
      throw new Error('文件不存在。');
    }
    await secondGate.promise;
    return { ok: true, via: 'browser' };
  });

  const first = store.download({ id: 'ws', path: 'a.txt' }, '/work/a.txt');
  const second = store.download({ id: 'ws', path: 'b.txt' }, '/work/b.txt');
  assert.deepEqual([...store.getSnapshot().downloading].sort(), ['/work/a.txt', '/work/b.txt']);

  firstGate.resolve();
  await first;
  assert.equal(store.getSnapshot().downloadFailure?.text, '无法下载 a.txt：文件不存在。');

  secondGate.resolve();
  await second;
  assert.equal(store.getSnapshot().downloadNotice?.text, '已开始下载 b.txt。');
  assert.equal(store.getSnapshot().downloadFailure?.text, '无法下载 a.txt：文件不存在。');

  store.clearDownloadFailure();
  assert.equal(store.getSnapshot().downloadFailure, undefined);
  assert.equal(store.getSnapshot().downloadNotice?.text, '已开始下载 b.txt。');
});
