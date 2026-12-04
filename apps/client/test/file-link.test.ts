// carries: apps/client/src/renderer/file-link.ts
// A reply's file paths (file-link.ts): which Markdown links and inline code name a file, with their `:line[:col]` or
// `#L` line, and how a click finds the file — the session directory, then the workspace root, then the host's search by
// path suffix (one match opens, several are offered, none is said) — before the files panel opens it (open-in-files.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileLinkFromCode, fileLinkFromHref, fileLinkFromWebUrl, fileLinkName, resolveFileLink, searchSuffix } from '../src/renderer/file-link.ts';
import type { FileLinkPlace, FileSearchResult } from '../src/renderer/file-link.ts';
import type { OpenInFilesRequest, OpenInFilesResult } from '../src/renderer/open-in-files.ts';

test('a Markdown link to a file is a relative or absolute path or a file: URL, with an optional line', () => {
  const cases: [string, ReturnType<typeof fileLinkFromHref>][] = [
    ['src/a.ts', { path: 'src/a.ts' }],
    ['./a.ts', { path: './a.ts' }],
    ['../lib/b.go', { path: '../lib/b.go' }],
    ['README.md', { path: 'README.md' }],
    ['Makefile', { path: 'Makefile' }],
    ['/root/code/x/y.rs', { path: '/root/code/x/y.rs' }],
    ['file:///root/code/x/y.rs', { path: '/root/code/x/y.rs' }],
    ['file:///root/code/x/y.rs#L7', { path: '/root/code/x/y.rs', line: 7 }],
    ['src/a.ts#L12', { path: 'src/a.ts', line: 12 }],
    ['src/a.ts#L12C3', { path: 'src/a.ts', line: 12, column: 3 }],
    ['src/a.ts#L12-L20', { path: 'src/a.ts', line: 12 }],
    ['src/a.ts:42', { path: 'src/a.ts', line: 42 }],
    ['src/a.ts:42:7', { path: 'src/a.ts', line: 42, column: 7 }],
    ['a.ts:12', { path: 'a.ts', line: 12 }],
    ['src/a.ts#section', { path: 'src/a.ts' }],
    ['src/a.ts?plain=1', { path: 'src/a.ts' }],
    // react-markdown hands the href percent-encoded.
    ['docs/%E8%AE%BE%E8%AE%A1.md', { path: 'docs/设计.md' }],
    ['docs/design%20brief%20%231.md', { path: 'docs/design brief #1.md' }],
    ['apps/client/', { path: 'apps/client/' }],
  ];
  for (const [href, expected] of cases) assert.deepEqual(fileLinkFromHref(href), expected, href);
  for (const href of ['https://github.com/a/b/blob/main/src/a.ts', 'http://example.com/a.md', 'mailto:me@example.com',
    'javascript:alert(1)', 'data:text/plain,a.ts', 'vscode://file/x/a.ts', 'file://server/share/a.ts', '#heading', '//cdn.example.com/a.js',
    'design', '', '   ', 'C:/work/a.ts', 'localhost:8080', 'src/a.ts:0']) {
    assert.equal(fileLinkFromHref(href), undefined, href);
  }
});

test('inline code names a file when it reads as a path with a file name, with an optional line', () => {
  const cases: [string, ReturnType<typeof fileLinkFromCode>][] = [
    ['indexer/traits.rs', { path: 'indexer/traits.rs' }],
    ['scheduling/selector/reference.rs', { path: 'scheduling/selector/reference.rs' }],
    ['routing_host.rs', { path: 'routing_host.rs' }],
    ['package.json', { path: 'package.json' }],
    ['apps/client/src/renderer/App.tsx:478', { path: 'apps/client/src/renderer/App.tsx', line: 478 }],
    ['src/a.ts:12:5', { path: 'src/a.ts', line: 12, column: 5 }],
    ['src/a.ts#L9', { path: 'src/a.ts', line: 9 }],
    ['src/a.ts:10-20', { path: 'src/a.ts', line: 10 }],
    ['/root/code/aicoding/osp-ws/AGENTS.md', { path: '/root/code/aicoding/osp-ws/AGENTS.md' }],
    ['./scripts/build.sh', { path: './scripts/build.sh' }],
    ['../x/y.py', { path: '../x/y.py' }],
    ['Makefile', { path: 'Makefile' }],
    ['apps/workstation/Dockerfile', { path: 'apps/workstation/Dockerfile' }],
    ['.gitignore', { path: '.gitignore' }],
    ['apps/.env', { path: 'apps/.env' }],
    ['docs/设计说明.md', { path: 'docs/设计说明.md' }],
    ['lib/foo.bar', { path: 'lib/foo.bar' }],
  ];
  for (const [text, expected] of cases) assert.deepEqual(fileLinkFromCode(text), expected, text);
  for (const text of ['apply_event', 'find_matches_for_request', 'application/json', 'origin/main', 'and/or', 'km/h',
    'JSON.parse', 'process.env', 'window.location', 'foo.bar', 'example.com', 'v1.2.3', 'e.g.', '1/2.5', '127.0.0.1:8080',
    'npm run test', 'a/b.ts c', 'https://example.com/a.ts', 'std::fs::read', 'node:fs', '@types/node', '@scope/pkg/a.ts',
    '~/notes.md', 'a//b.ts', 'src/', '*.ts', 'src/*.ts', '$HOME/a.md', 'a\\b.ts', 'github.com/x/y', '', '.', '..', '/',
    'x'.repeat(600) + '.ts']) {
    assert.equal(fileLinkFromCode(text), undefined, text);
  }
});

test('a web link to a source file names the file in a repository, after a code host\'s blob/<ref>/, with its line', () => {
  const cases: [string, ReturnType<typeof fileLinkFromWebUrl>][] = [
    ['https://github.com/ai-dynamo/dynamo/blob/main/lib/kv-router/src/indexer/traits.rs',
      { path: 'lib/kv-router/src/indexer/traits.rs' }],
    ['https://github.com/ai-dynamo/dynamo/blob/0123456789abcdef0123456789abcdef01234567/lib/a.rs#L12',
      { path: 'lib/a.rs', line: 12 }],
    ['https://github.com/o/r/blob/v1.2/src/a.ts#L12-L20', { path: 'src/a.ts', line: 12 }],
    ['https://github.com/o/r/raw/main/docs/guide.md', { path: 'docs/guide.md' }],
    ['https://github.com/o/r/blame/main/src/a.go', { path: 'src/a.go' }],
    ['https://gitlab.com/g/p/-/blob/main/src/main.py#L3', { path: 'src/main.py', line: 3 }],
    ['https://bitbucket.org/o/r/src/main/src/App.java', { path: 'src/App.java' }],
    ['https://raw.githubusercontent.com/o/r/main/scripts/build.sh', { path: 'scripts/build.sh' }],
    ['https://github.com/o/r/blob/main/Makefile', { path: 'Makefile' }],
    ['https://example.com/specs/api.yaml', { path: 'specs/api.yaml' }],
    ['https://github.com/o/r/blob/main/docs/%E8%AE%BE%E8%AE%A1.md', { path: 'docs/设计.md' }],
  ];
  for (const [url, expected] of cases) assert.deepEqual(fileLinkFromWebUrl(url), expected, url);
  // Pages, folders, a repository's front page and a file without a source extension show no icon.
  for (const url of ['https://example.com/docs', 'https://example.com/', 'https://nodejs.org/api/fs.html', 'https://example.com/a.php',
    'https://github.com/o/r', 'https://github.com/o/r/tree/main/src', 'https://github.com/o/r/blob/main/', 'https://example.com/x.tar.gz',
    'https://github.com/o/r/pull/12', 'mailto:me@example.com', 'src/a.ts', 'not a url', 'https://user:pw@example.com/a.ts']) {
    assert.equal(fileLinkFromWebUrl(url), undefined, url);
  }
});

test('the link\'s accessible name says where it opens, with the line', () => {
  assert.equal(fileLinkName({ path: 'indexer/traits.rs' }), '在文件浏览器中打开 indexer/traits.rs');
  assert.equal(fileLinkName({ path: 'src/a.ts', line: 12, column: 3 }), '在文件浏览器中打开 src/a.ts 第 12 行');
});

test('the search looks for the path without its leading ./ and ../ names', () => {
  assert.equal(searchSuffix('indexer/traits.rs'), 'indexer/traits.rs');
  assert.equal(searchSuffix('./a/b.ts'), 'a/b.ts');
  assert.equal(searchSuffix('../../indexer/traits.rs'), 'indexer/traits.rs');
  assert.equal(searchSuffix('a/./b//c.ts'), 'a/b/c.ts');
  assert.equal(searchSuffix('a/../b.ts'), 'b.ts');
  assert.equal(searchSuffix('apps/client/'), undefined);
  assert.equal(searchSuffix('..'), undefined);
});

/** A host with these files below the session directory, and what each call asked. */
function host(files: string[], { search, failure }: { search?: FileSearchResult; failure?: OpenInFilesResult } = {}) {
  const opened: OpenInFilesRequest[] = [];
  const searched: string[] = [];
  let busy = 0;
  const deps = {
    open: async (request: OpenInFilesRequest): Promise<OpenInFilesResult> => {
      opened.push(request);
      if (failure) return failure;
      if (request.path.startsWith('/') || request.path.split('/').includes('..')) {
        return { ok: false, reason: 'outside', message: `${request.path} 不在会话目录内。` };
      }
      return files.includes(request.path) ? { ok: true, kind: 'file', path: request.path }
        : { ok: false, reason: 'missing', message: `会话目录里找不到 ${request.path}。` };
    },
    search: async (_sessionId: string, path: string): Promise<FileSearchResult> => {
      searched.push(path);
      return search ?? { matches: files.filter(file => file === path || file.endsWith(`/${path}`)), truncated: false };
    },
    searching: () => { busy += 1; },
  };
  return { deps, opened, searched, busy: () => busy };
}

const place: FileLinkPlace = { sessionId: 's1', cwd: '/w', root: '/w' };

test('a relative path opens from the session directory first, with its line', async () => {
  const { deps, opened, searched } = host(['src/a.ts']);
  assert.deepEqual(await resolveFileLink(place, { path: './src/a.ts', line: 12, column: 2 }, deps), { kind: 'opened', path: 'src/a.ts' });
  assert.deepEqual(opened, [{ sessionId: 's1', path: 'src/a.ts', line: 12, column: 2 }]);
  assert.deepEqual(searched, []);
});

test('a relative path the session directory lacks is tried from the workspace root, then searched by suffix', async () => {
  const nested: FileLinkPlace = { sessionId: 's1', cwd: '/w/repo', root: '/w' };
  const inRoot = host(['src/a.ts']);
  assert.deepEqual(await resolveFileLink(nested, { path: 'repo/src/a.ts' }, inRoot.deps), { kind: 'opened', path: 'src/a.ts' });
  assert.deepEqual(inRoot.opened.map(request => request.path), ['repo/src/a.ts', 'src/a.ts']);

  const unique = host(['lib/kv_router/indexer/traits.rs']);
  assert.deepEqual(await resolveFileLink(place, { path: 'indexer/traits.rs', line: 40 }, unique.deps),
    { kind: 'opened', path: 'lib/kv_router/indexer/traits.rs' });
  assert.deepEqual(unique.searched, ['indexer/traits.rs']);
  assert.equal(unique.busy(), 1);
  assert.deepEqual(unique.opened.at(-1), { sessionId: 's1', path: 'lib/kv_router/indexer/traits.rs', line: 40 });

  // From the workspace root the path lies outside the session directory, which the files panel cannot open: said so.
  const above = host([]);
  assert.deepEqual(await resolveFileLink(nested, { path: 'docs/plan.md' }, above.deps), { kind: 'message',
    text: '会话目录里找不到 docs/plan.md；工作空间根下的 /w/docs/plan.md 在会话目录之外，文件栏只能打开会话目录里的文件。' });
  assert.deepEqual(above.opened.map(request => request.path), ['docs/plan.md']);
  assert.deepEqual(above.searched, ['docs/plan.md']);

  // A path that climbs out of the session directory is searched by what follows its ../ names.
  const climbing = host(['lib/indexer/traits.rs']);
  assert.deepEqual(await resolveFileLink(place, { path: '../../indexer/traits.rs' }, climbing.deps),
    { kind: 'opened', path: 'lib/indexer/traits.rs' });
  assert.deepEqual(climbing.searched, ['indexer/traits.rs']);
});

test('several matches are offered, none is said, and a cut-short search says so', async () => {
  const several = host(['a/traits.rs', 'b/traits.rs']);
  assert.deepEqual(await resolveFileLink(place, { path: 'traits.rs' }, several.deps),
    { kind: 'choose', matches: ['a/traits.rs', 'b/traits.rs'], truncated: false });
  const none = host([]);
  assert.deepEqual(await resolveFileLink(place, { path: 'routing_host.rs' }, none.deps),
    { kind: 'message', text: '工作空间里找不到 routing_host.rs。' });
  const cut = host([], { search: { matches: [], truncated: true } });
  assert.deepEqual(await resolveFileLink(place, { path: 'routing_host.rs' }, cut.deps),
    { kind: 'message', text: '工作空间里找不到 routing_host.rs（文件太多，只查找了一部分）。' });
  const failed = host([], { search: { error: '主机暂时无法读取目录（HTTP 503），请稍后重试。' } });
  assert.deepEqual(await resolveFileLink(place, { path: 'routing_host.rs' }, failed.deps),
    { kind: 'message', text: '无法在工作空间里查找 routing_host.rs：主机暂时无法读取目录（HTTP 503），请稍后重试。' });
  // A directory link that is not there is not searched.
  const folder = host([]);
  assert.deepEqual(await resolveFileLink(place, { path: 'apps/client/' }, folder.deps),
    { kind: 'message', text: '工作空间里找不到 apps/client/。' });
  assert.deepEqual(folder.searched, []);
});

test('an absolute path opens only inside the session directory and is never searched', async () => {
  const nested: FileLinkPlace = { sessionId: 's1', cwd: '/w/repo', root: '/w' };
  const inside = host(['src/a.ts']);
  assert.deepEqual(await resolveFileLink(nested, { path: '/w/repo/src/a.ts', line: 3 }, inside.deps), { kind: 'opened', path: 'src/a.ts' });
  assert.deepEqual(inside.opened, [{ sessionId: 's1', path: 'src/a.ts', line: 3 }]);
  const outside = host(['src/a.ts']);
  assert.deepEqual(await resolveFileLink(nested, { path: '/etc/passwd' }, outside.deps),
    { kind: 'message', text: '/etc/passwd 不在工作空间内，未打开。' });
  assert.deepEqual(await resolveFileLink(nested, { path: '/w/other/b.ts' }, outside.deps),
    { kind: 'message', text: '/w/other/b.ts 不在会话目录内，文件栏只能打开会话目录里的文件。' });
  assert.deepEqual(await resolveFileLink(nested, { path: '/w/repo/missing.ts' }, outside.deps),
    { kind: 'message', text: '工作空间里找不到 /w/repo/missing.ts。' });
  assert.deepEqual(outside.opened.map(request => request.path), ['missing.ts']);
  assert.deepEqual(outside.searched, []);
});

test('a host failure while opening is said as the files panel words it, without searching', async () => {
  const failure: OpenInFilesResult = { ok: false, reason: 'unavailable', message: '无法连接主机，未能打开 src/a.ts。' };
  const down = host([], { failure });
  assert.deepEqual(await resolveFileLink(place, { path: 'src/a.ts' }, down.deps), { kind: 'message', text: failure.message });
  assert.deepEqual(down.searched, []);
  const elsewhere: OpenInFilesResult = { ok: false, reason: 'no-session', message: '该会话没有在窗格中打开，无法在文件栏中显示 src/a.ts。' };
  assert.deepEqual(await resolveFileLink(place, { path: 'src/a.ts' }, host([], { failure: elsewhere }).deps), { kind: 'message', text: elsewhere.message });
});
