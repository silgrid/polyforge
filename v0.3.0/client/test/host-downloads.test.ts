// carries: v0.3.0/client/src/main/host-downloads.ts, v0.3.0/client/src/main/index.ts
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { allowsHostDownload, createHostDownloads } from '../src/main/host-downloads.ts';
import type { HostDownload } from '../src/main/host-downloads.ts';

const origin = 'https://host.example.ts.net';
const download = `${origin}/api/sessions/s-1_A/file-download?path=${encodeURIComponent('迁移/数据包.tar.gz')}`;

/** A stand-in for Electron's DownloadItem: the test plays its progress and its end. */
function fakeItem(name: string, total: number) {
  const item = Object.assign(new EventEmitter(), {
    received: 0, savePath: '', dialog: undefined as { title?: string; defaultPath?: string } | undefined,
    getFilename: () => name, getSavePath: () => item.savePath, getReceivedBytes: () => item.received, getTotalBytes: () => total,
    setSaveDialogOptions(options: { title?: string; defaultPath?: string }) { item.dialog = options; },
  });
  return item;
}

test('a host page downloads only its own host\'s session files and export kit, redirects included', () => {
  assert.equal(allowsHostDownload(origin, [download]), true);
  // 「导入」's 「下载导出工具」 (settings/ImportV02.tsx, workstation/service/import-v02-upload.ts).
  assert.equal(allowsHostDownload(origin, [`${origin}/api/import-v02/kit`]), true);
  assert.equal(allowsHostDownload(`${origin}/`, [`${origin}/api/sessions/x/file-download`]), true);
  assert.equal(allowsHostDownload('http://127.0.0.1:30141', ['http://127.0.0.1:30141/api/sessions/x/file-download?path=a']), true);
  for (const urls of [
    [],
    ['https://other.example/api/sessions/x/file-download?path=a'],
    ['http://host.example.ts.net/api/sessions/x/file-download?path=a'],
    ['https://host.example.ts.net:8443/api/sessions/x/file-download?path=a'],
    ['https://user:pw@host.example.ts.net/api/sessions/x/file-download?path=a'],
    ['https://other.example/api/import-v02/kit'],
    [`${origin}/api/import-v02/kit/extra`],
    [`${origin}/api/import-v02/kitx`],
    [`${origin}/api/import-v02/uploads`],
    [`${origin}/api/import-v02/kit`, 'https://other.example/api/import-v02/kit'],
    [`${origin}/api/sessions/x/file-preview?path=a`],
    [`${origin}/api/sessions/x/file-download/extra`],
    [`${origin}/api/sessions/x%2Fy/file-download`],
    [`${origin}/app/evil.exe`],
    ['data:application/octet-stream,boom'],
    ['blob:https://host.example.ts.net/1234'],
    ['not a url'],
    // Allowed at first, redirected elsewhere.
    [download, 'https://other.example/payload.bin'],
  ]) assert.equal(allowsHostDownload(origin, urls), false, JSON.stringify(urls));
  assert.equal(allowsHostDownload('not an origin', [download]), false);
});

test('an allowed download opens the save panel in Downloads, shows progress, and reports its end', () => {
  const progress: number[] = [];
  const finished: string[] = [];
  const failed: string[] = [];
  const downloads = createHostDownloads({ downloads: () => '/Users/me/Downloads', progress: value => progress.push(value),
    finished: path => finished.push(path), failed: message => failed.push(message) });
  const a = fakeItem('数据包.tar.gz', 400);
  const b = fakeItem('notes.txt', 100);
  const c = fakeItem('stream.log', 0);
  for (const item of [a, b, c]) downloads.save(item as HostDownload);
  assert.deepEqual(a.dialog, { title: '下载文件', defaultPath: join('/Users/me/Downloads', '数据包.tar.gz') });
  a.received = 100;
  b.received = 50;
  a.emit('updated');
  assert.deepEqual(progress, [150 / 500]);
  a.savePath = '/Users/me/Downloads/数据包.tar.gz';
  a.received = 400;
  a.emit('done', {}, 'completed');
  assert.deepEqual(finished, ['/Users/me/Downloads/数据包.tar.gz']);
  b.emit('done', {}, 'interrupted');
  assert.deepEqual(failed, ['「notes.txt」没有下载完：连接中断或主机拒绝了下载。请在文件栏重新下载。']);
  // Only a download of unknown size runs: indeterminate; a cancelled save panel ends it without a word.
  assert.equal(progress.at(-1), 2);
  c.emit('done', {}, 'cancelled');
  assert.equal(progress.at(-1), -1);
  assert.equal(finished.length + failed.length, 2);
});

test('the app hands its host pages\' downloads to host-downloads.ts instead of refusing every one', () => {
  const main = readFileSync('src/main/index.ts', 'utf8');
  const handler = main.slice(main.indexOf("profile.on('will-download'"));
  assert.match(handler, /^profile\.on\('will-download', \(event, item, contents\) => \{/);
  assert.match(handler.slice(0, 600), /allowsHostDownload\(host\.origin, item\.getURLChain\(\)\)\) hostDownloads\.save\(item\);\s+else event\.preventDefault\(\);/);
});
