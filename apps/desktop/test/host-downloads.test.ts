// carries: apps/desktop/src/main/host-downloads.ts, apps/desktop/src/main/index.ts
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

test('a host page downloads only its own host\'s session files and the pictures it made itself, redirects included', () => {
  assert.equal(allowsHostDownload(origin, [download]), true);
  assert.equal(allowsHostDownload(`${origin}/`, [`${origin}/api/sessions/x/file-download`]), true);
  assert.equal(allowsHostDownload('http://127.0.0.1:30141', ['http://127.0.0.1:30141/api/sessions/x/file-download?path=a']), true);
  // A session diagram's 「SVG」 (renderer/MarkdownDiagram.tsx): a blob: the page made, so of the page's own origin.
  assert.equal(allowsHostDownload(origin, ['blob:https://host.example.ts.net/0b5e1c2a-7d1f-4f43-9a51-1d2c3b4a5f60'], 'image/svg+xml;charset=utf-8'), true);
  assert.equal(allowsHostDownload('http://127.0.0.1:30141', ['blob:http://127.0.0.1:30141/1234'], 'image/svg+xml'), true);
  for (const urls of [
    [],
    ['https://other.example/api/sessions/x/file-download?path=a'],
    ['http://host.example.ts.net/api/sessions/x/file-download?path=a'],
    ['https://host.example.ts.net:8443/api/sessions/x/file-download?path=a'],
    ['https://user:pw@host.example.ts.net/api/sessions/x/file-download?path=a'],
    // The export skill's route names its published address as JSON; it is never a host download.
    [`${origin}/api/import-v02/kit`],
    [`${origin}/api/sessions/x/file-preview?path=a`],
    [`${origin}/api/sessions/x/file-download/extra`],
    [`${origin}/api/sessions/x%2Fy/file-download`],
    [`${origin}/app/evil.exe`],
    ['data:application/octet-stream,boom'],
    // A blob of another origin, of an opaque one (a sandboxed frame), or of the host's name on another scheme or port.
    ['blob:https://other.example/1234'],
    ['blob:null/1234'],
    ['blob:http://host.example.ts.net/1234'],
    ['blob:https://host.example.ts.net:8443/1234'],
    ['blob:https://host.example.ts.net/1234', 'https://other.example/payload.bin'],
    ['not a url'],
    // Allowed at first, redirected elsewhere.
    [download, 'https://other.example/payload.bin'],
  ]) assert.equal(allowsHostDownload(origin, urls), false, JSON.stringify(urls));
  assert.equal(allowsHostDownload('not an origin', [download]), false);
});

test('a file of the workspace\'s static pages downloads, from the host\'s origin and its preview origin', () => {
  const previewOrigin = 'https://host.example.ts.net:8444';
  for (const url of [`${origin}/files/osp-ws/report/data.csv`, `${previewOrigin}/files/osp-ws/kit/%E5%8C%85.zip?v=2`]) {
    assert.equal(allowsHostDownload(origin, [url], 'application/octet-stream'), true, url);
  }
  for (const urls of [
    ['https://other.example/files/osp-ws/a.zip'],
    ['http://host.example.ts.net:8444/files/osp-ws/a.zip'],
    [`${previewOrigin}/preview/5173/a.zip`],
    [`${previewOrigin}/files/osp-ws/..%2f..%2fapi/x`],
    // A redirect that ends elsewhere.
    [`${previewOrigin}/files/osp-ws/a.zip`, 'https://other.example/a.zip'],
  ]) assert.equal(allowsHostDownload(origin, urls, 'application/octet-stream'), false, JSON.stringify(urls));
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
  assert.deepEqual(failed, ['「notes.txt」没有下载完：连接中断或主机拒绝了下载。请重新下载。']);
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
  // A preview window's page counts as its host's, as a 网页 tab's does (a frame of the host page).
  assert.match(main.slice(main.indexOf('function openPreview(')), /^function openPreview\([^]{0,400}?previewOrigins\.set\(contents, origin\);/);
  assert.match(handler.slice(0, 600), /allHosts\(\)\.find\(view => view\.contents === contents\)\?\.origin \?\? previewOrigins\.get\(contents\);/);
  assert.match(handler.slice(0, 600),
    /allowsHostDownload\(origin, item\.getURLChain\(\), item\.getMimeType\(\)\)\) hostDownloads\.save\(item\);\s+else event\.preventDefault\(\);/);
});

test('an image the page holds — a blob of its own host, of an image type — downloads too (the image zoom\'s 「下载」)', () => {
  const blob = `blob:${origin}/2b0c6a1e-0f5c-4a57-9a5e-5d2f8f6ad1aa`;
  for (const mime of ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml']) assert.equal(allowsHostDownload(origin, [blob], mime), true, mime);
  for (const [urls, mime] of [
    [[blob], undefined], [[blob], ''], [[blob], 'text/html'], [[blob], 'application/octet-stream'],
    [['blob:https://other.example/1'], 'image/png'], [['blob:http://host.example.ts.net/1'], 'image/png'],
    [['blob:https://user:pw@host.example.ts.net/1'], 'image/png'], [[blob, blob], 'image/png'],
    [['data:image/png;base64,iVBORw0KGgo='], 'image/png'], [[`${origin}/app/a.png`], 'image/png'],
  ] as const) assert.equal(allowsHostDownload(origin, urls, mime), false, `${JSON.stringify(urls)} ${mime}`);
  // The session file route stays allowed whatever type the host names.
  assert.equal(allowsHostDownload(origin, [download], 'application/octet-stream'), true);
});

test('「打开原图」: a host page opens its own image blob in a window that runs no script; every other window stays refused', () => {
  const main = readFileSync('src/main/index.ts', 'utf8');
  // The launcher's own handler comes first in the file (it opens only the tailnet's login site); the host pages' is last.
  const handler = main.slice(main.lastIndexOf('contents.setWindowOpenHandler(({ url }) => {'));
  assert.match(handler.slice(0, 900), /if \(isPageBlob\(origin, url\)\) return \{ action: 'allow', overrideBrowserWindowOptions: imageWindow \};/);
  assert.match(handler.slice(0, 900), /return \{ action: 'deny' \};/);
  assert.match(main, /const imageWindow = \{[^;]*webPreferences: \{ \.\.\.isolatedPreferences, javascript: false \}/s);
});
