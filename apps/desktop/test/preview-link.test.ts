// carries: apps/desktop/src/renderer/preview-link.ts
// A reply's preview links (preview-link.ts, polyforge#286 dev.31 PREVIEW): the bare /preview/<port>/ path the session
// rules ask for, and the dev server's own local address under it, become the host's /preview/<port>/ link; the port list
// the 「预览」 dialog reads is checked before it is shown.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Root } from 'mdast';
import { atPreviewOrigin, filesHref, previewHref, previewList, previewTarget, remarkPreviewLinks, splitPreviewText } from '../src/renderer/preview-link.ts';

const T = { timeout: 10_000 };

test('a preview address: the bare path, or the dev server\'s local URL under the same port; anything else is none', T, () => {
  const cases: [string, string | undefined][] = [
    ['/preview/5173/', '/preview/5173/'],
    ['/preview/5173/src/App.tsx?x=1#top', '/preview/5173/src/App.tsx?x=1#top'],
    ['/preview/65535/', '/preview/65535/'],
    ['http://localhost:5173/preview/5173/', '/preview/5173/'],
    ['http://127.0.0.1:3000/preview/3000/about?q=1', '/preview/3000/about?q=1'],
    ['https://[::1]:8080/preview/8080/', '/preview/8080/'],
    ['/preview/5173', undefined],
    ['/preview/0/', undefined],
    ['/preview/05173/', undefined],
    ['/preview/65536/', undefined],
    ['/preview/abc/', undefined],
    ['/preview/5173/ x', undefined],
    ['http://localhost:5173/', undefined],
    ['http://localhost:5174/preview/5173/', undefined],
    ['https://example.com/preview/5173/', undefined],
    ['http://user@localhost:5173/preview/5173/', undefined],
    ['src/preview/5173/', undefined],
  ];
  for (const [text, expected] of cases) assert.equal(previewHref(text), expected, text);
});

test('plain text: each /preview/<port>/ path is a link, trailing punctuation and other paths left as text', T, () => {
  assert.deepEqual(splitPreviewText('打开 /preview/5173/ 看看。'), [{ text: '打开 ' }, { href: '/preview/5173/', text: '/preview/5173/' }, { text: ' 看看。' }]);
  assert.deepEqual(splitPreviewText('预览：/preview/5173/。'), [{ text: '预览：' }, { href: '/preview/5173/', text: '/preview/5173/' }, { text: '。' }]);
  assert.deepEqual(splitPreviewText('(/preview/3000/about), then /preview/8080/x.'), [{ text: '(' },
    { href: '/preview/3000/about', text: '/preview/3000/about' }, { text: '), then ' }, { href: '/preview/8080/x', text: '/preview/8080/x' }, { text: '.' }]);
  for (const text of ['src/preview/5173/a', 'nothing here', '/preview/5173', 'http://host/preview/5173/']) {
    assert.deepEqual(splitPreviewText(text), [{ text }], text);
  }
});

test('the remark plugin links preview paths in text, never inside a link or code', T, () => {
  const tree: Root = { type: 'root', children: [
    { type: 'paragraph', children: [
      { type: 'text', value: '在 /preview/5173/ 打开，' },
      { type: 'strong', children: [{ type: 'text', value: '/preview/3000/' }] },
      { type: 'inlineCode', value: '/preview/8080/' },
      { type: 'link', url: 'https://example.com', children: [{ type: 'text', value: '/preview/4000/' }] },
    ] },
    { type: 'code', value: '/preview/9000/' },
  ] };
  remarkPreviewLinks()(tree);
  assert.deepEqual(tree.children[0], { type: 'paragraph', children: [
    { type: 'text', value: '在 ' },
    { type: 'link', url: '/preview/5173/', children: [{ type: 'text', value: '/preview/5173/' }] },
    { type: 'text', value: ' 打开，' },
    { type: 'strong', children: [{ type: 'link', url: '/preview/3000/', children: [{ type: 'text', value: '/preview/3000/' }] }] },
    { type: 'inlineCode', value: '/preview/8080/' },
    { type: 'link', url: 'https://example.com', children: [{ type: 'text', value: '/preview/4000/' }] },
  ] });
  assert.deepEqual(tree.children[1], { type: 'code', value: '/preview/9000/' });
});

test('the port list names the host\'s preview origin: an http(s) origin, or null; anything else is unreadable', T, () => {
  assert.deepEqual(previewList({ ports: [], origin: 'http://127.0.0.1:30144' }), { ports: [], origin: 'http://127.0.0.1:30144' });
  assert.deepEqual(previewList({ ports: [], origin: null }), { ports: [], origin: null });
  assert.deepEqual(previewList({ ports: [] }), { ports: [], origin: null });
  for (const origin of ['http://127.0.0.1:30144/', 'http://127.0.0.1:30144/preview/', 'javascript:alert(1)', 'ftp://h:1', 'not a url', 7, ''] as unknown[]) {
    assert.equal(previewList({ ports: [], origin }), undefined, String(origin));
  }
  assert.equal(atPreviewOrigin('/preview/5173/a', 'https://box.example:8443'), 'https://box.example:8443/preview/5173/a');
  assert.equal(atPreviewOrigin('/preview/5173/a', null), '/preview/5173/a');
});

const previewPorts = (value: Record<string, unknown>) => previewList(value)?.ports;

test('the port list: rows of a port with an optional command and folder; anything else is unreadable', T, () => {
  // A dev.31 host names no owner: unknown (null), as an owner of a kind this page does not know.
  assert.deepEqual(previewPorts({ ports: [{ port: 5173, process: 'node vite', cwd: 'demo/app' }, { port: 8080, process: null, cwd: null }] }),
    [{ port: 5173, process: 'node vite', cwd: 'demo/app', owner: null }, { port: 8080, process: null, cwd: null, owner: null }]);
  // 端口 (PORTS): who started each listener.
  assert.deepEqual(previewPorts({ ports: [
    { port: 3000, process: null, cwd: null, owner: { kind: 'session', id: 's-1' } },
    { port: 3001, process: null, cwd: null, owner: { kind: 'terminal' } },
    { port: 3002, process: null, cwd: null, owner: { kind: 'work-item', id: 'wi_9' } },
    { port: 3003, process: null, cwd: null, owner: { kind: 'robot' } },
    { port: 3004, process: null, cwd: null, owner: { kind: 'session', id: 7 } },
  ] })?.map(row => row.owner), [{ kind: 'session', id: 's-1' }, { kind: 'terminal' }, { kind: 'work-item', id: 'wi_9' }, null, null]);
  assert.deepEqual(previewPorts({ ports: [] }), []);
  for (const bad of [{}, { ports: 'x' }, { ports: [{ port: '5173', process: null, cwd: null }] }, { ports: [{ port: 0, process: null, cwd: null }] },
    { ports: [{ port: 5173, process: 7, cwd: null }] }]) assert.equal(previewPorts(bad), undefined, JSON.stringify(bad));
});

test('a preview address as a 网页 tab opens it: its port and the path under /preview/<port> (PORTS)', T, () => {
  assert.deepEqual(previewTarget('/preview/5173/'), { port: 5173, path: '/' });
  assert.deepEqual(previewTarget('/preview/8080/about?x=1#top'), { port: 8080, path: '/about?x=1#top' });
  assert.deepEqual(previewTarget('http://localhost:5173/preview/5173/a'), { port: 5173, path: '/a' });
  // Dot segments resolve first: a path that stays under the port keeps it, one that leaves it (to another port, the API)
  // names none (review of PORTS: the tab followed /preview/5173/../5174/ to port 5174).
  assert.deepEqual(previewTarget('/preview/5173/a/../b?x=1'), { port: 5173, path: '/b?x=1' });
  assert.deepEqual(previewTarget('/preview/5173/a/%2e%2e/c'), { port: 5173, path: '/c' });
  for (const none of ['/preview/0/', '/preview/5173', '/files/a', 'https://example.com/preview/5173/', '/preview/70000/',
    '/preview/5173/../5174/', '/preview/5173/%2e%2e/5174/', '/preview/5173/%2E%2E/5174/', '/preview/5173/../../api/sessions',
    'http://localhost:5173/preview/5173/../5174/']) {
    assert.equal(previewTarget(none), undefined, none);
  }
});

test('a static file address /files/<workspace>/… is a link opened in a page of its own (no 网页 tab); a dot segment or an escaped separator is none', T, () => {
  for (const ok of ['/files/acme/report/', '/files/acme/report/index.html?x=1#a', '/files/acme/%E6%8A%A5%E5%91%8A/', '/files/acme/a.b/c']) {
    assert.equal(filesHref(ok), ok, ok);
    assert.equal(previewHref(ok), ok, ok);
    assert.equal(previewTarget(ok), undefined, ok);
  }
  for (const bad of ['/files/', '/files/acme', '/files//report/', '/files/acme/../../api/web-auth', '/files/acme/%2e%2e/x', '/files/acme/a%2fb',
    '/files/acme/a%5Cb', '/files/acme/re port/', 'http://localhost:5173/files/acme/x', '/filesx/acme/x', '/files/./x/']) {
    assert.equal(previewHref(bad), undefined, bad);
  }
  assert.deepEqual(splitPreviewText('打开 /files/acme/report/ 看看。路径 a/files/b/ 不是。'), [
    { text: '打开 ' }, { href: '/files/acme/report/', text: '/files/acme/report/' }, { text: ' 看看。路径 a/files/b/ 不是。' }]);
  assert.deepEqual(splitPreviewText('/files/acme/../x/'), [{ text: '/files/acme/../x/' }]);
  assert.equal(atPreviewOrigin('/files/acme/report/', 'https://box.example:8443'), 'https://box.example:8443/files/acme/report/');
});
