// carries: apps/desktop/src/renderer/open-in-files.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveOpenInFiles, sessionRelativePath } from '../src/renderer/open-in-files.ts';
import type { PathProbe } from '../src/renderer/open-in-files.ts';

test('a path becomes one relative to the session directory', () => {
  const cwd = '/work/repo';
  assert.deepEqual(sessionRelativePath(cwd, 'src/a.ts'), { path: 'src/a.ts' });
  assert.deepEqual(sessionRelativePath(cwd, './src//a.ts'), { path: 'src/a.ts' });
  assert.deepEqual(sessionRelativePath(cwd, 'src/./lib/../a.ts'), { path: 'src/a.ts' });
  assert.deepEqual(sessionRelativePath(cwd, '/work/repo/src/a.ts'), { path: 'src/a.ts' });
  assert.deepEqual(sessionRelativePath(`${cwd}/`, '/work/repo/src/a.ts'), { path: 'src/a.ts' });
  // The directory itself.
  assert.deepEqual(sessionRelativePath(cwd, '/work/repo'), { path: '' });
  assert.deepEqual(sessionRelativePath(cwd, '.'), { path: '' });
  assert.deepEqual(sessionRelativePath(cwd, 'src/'), { path: 'src' });
  // A root session directory holds every absolute path.
  assert.deepEqual(sessionRelativePath('/', '/etc/hosts'), { path: 'etc/hosts' });
  // Names with spaces, # and non-ASCII letters stay as they are.
  assert.deepEqual(sessionRelativePath(cwd, 'docs/design brief #1.md'), { path: 'docs/design brief #1.md' });
  assert.deepEqual(sessionRelativePath(cwd, '迁移/说明.md'), { path: '迁移/说明.md' });
});

test('a path outside the session directory or one the host would refuse is not opened', () => {
  const cwd = '/work/repo';
  assert.deepEqual(sessionRelativePath(cwd, '/work/other/a.ts'), { reason: 'outside' });
  // A sibling sharing the directory's name as a prefix is outside too.
  assert.deepEqual(sessionRelativePath(cwd, '/work/repo-old/a.ts'), { reason: 'outside' });
  assert.deepEqual(sessionRelativePath(cwd, '../a.ts'), { reason: 'outside' });
  assert.deepEqual(sessionRelativePath(cwd, 'src/../../a.ts'), { reason: 'outside' });
  assert.deepEqual(sessionRelativePath(cwd, '/work/repo/../other/a.ts'), { reason: 'outside' });
  // The home directory is not the session directory.
  assert.deepEqual(sessionRelativePath(cwd, '~/notes.md'), { reason: 'outside' });
  assert.deepEqual(sessionRelativePath(cwd, ''), { reason: 'invalid' });
  assert.deepEqual(sessionRelativePath(cwd, 'src\\a.ts'), { reason: 'invalid' });
  assert.deepEqual(sessionRelativePath(cwd, 'a\u0000b'), { reason: 'invalid' });
  assert.deepEqual(sessionRelativePath(cwd, `${'x'.repeat(256)}.ts`), { reason: 'invalid' });
  assert.deepEqual(sessionRelativePath(cwd, Array.from({ length: 65 }, () => 'd').join('/')), { reason: 'invalid' });
});

/** A host double: `files` are regular files, `directories` directories; anything else answers `missing` (404). */
function host(files: string[], directories: string[] = [], status?: number): { probe: PathProbe; asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    probe: async (sessionId, path) => {
      asked.push(`${sessionId}:${path}`);
      if (status === 0) return { network: true };
      if (status !== undefined) return { status };
      return files.includes(path) ? { kind: 'file' } : directories.includes(path) ? { kind: 'directory' } : { status: 404 };
    },
  };
}

test('opening resolves the path, asks the host once and says what it found', async () => {
  const session = { id: 's1', cwd: '/work/repo' };
  const files = host(['src/a.ts'], ['src']);
  assert.deepEqual(await resolveOpenInFiles({ sessionId: 's1', path: '/work/repo/src/a.ts', line: 12 }, session, files.probe),
    { ok: true, kind: 'file', path: 'src/a.ts' });
  assert.deepEqual(await resolveOpenInFiles({ sessionId: 's1', path: './src' }, session, files.probe),
    { ok: true, kind: 'directory', path: 'src' });
  assert.deepEqual(files.asked, ['s1:src/a.ts', 's1:src']);
});

test('a failure leaves the panel alone and carries the words the caller may show', async () => {
  const session = { id: 's1', cwd: '/work/repo' };
  const request = (path: string) => ({ sessionId: 's1', path });
  const none = host([]);
  assert.deepEqual(await resolveOpenInFiles(request('src/gone.ts'), session, none.probe),
    { ok: false, reason: 'missing', message: '会话目录里找不到 src/gone.ts。' });
  assert.deepEqual(await resolveOpenInFiles(request('/etc/passwd'), session, none.probe),
    { ok: false, reason: 'outside', message: '/etc/passwd 不在会话目录内。' });
  assert.deepEqual(await resolveOpenInFiles(request('a\\b'), session, none.probe),
    { ok: false, reason: 'invalid', message: '无法识别的文件路径：a\\b' });
  // Neither an outside nor an invalid path reaches the host.
  assert.deepEqual(none.asked, ['s1:src/gone.ts']);
  assert.deepEqual(await resolveOpenInFiles(request('a.ts'), undefined, none.probe),
    { ok: false, reason: 'no-session', message: '该会话没有在窗格中打开，无法在文件栏中显示 a.ts。' });
  assert.deepEqual(await resolveOpenInFiles(request('a.ts'), session, host([], [], 403).probe),
    { ok: false, reason: 'forbidden', message: '无权读取 a.ts。' });
  assert.deepEqual(await resolveOpenInFiles(request('a.ts'), session, host([], [], 400).probe),
    { ok: false, reason: 'invalid', message: '无法识别的文件路径：a.ts' });
  assert.deepEqual(await resolveOpenInFiles(request('a.ts'), session, host([], [], 503).probe),
    { ok: false, reason: 'unavailable', message: '主机暂时无法读取 a.ts（HTTP 503）。' });
  assert.deepEqual(await resolveOpenInFiles(request('a.ts'), session, host([], [], 401).probe),
    { ok: false, reason: 'unavailable', message: '主机暂时无法读取 a.ts（HTTP 401）。' });
  assert.deepEqual(await resolveOpenInFiles(request('a.ts'), session, host([], [], 0).probe),
    { ok: false, reason: 'unavailable', message: '无法连接主机，未能打开 a.ts。' });
});

test('a path in another registered workspace is read through that workspace\'s place id, its failures naming the workspace', async () => {
  const session = { id: 's1', cwd: '/work/repo' };
  const workspace = { id: 'workspace-gmi', name: 'gmi-ws', path: '/work/gmi-ws' };
  const files = host(['.repo/x/Cargo.toml']);
  assert.deepEqual(await resolveOpenInFiles({ sessionId: 's1', path: '.repo/x/Cargo.toml', workspace, line: 3 }, session, files.probe),
    { ok: true, kind: 'file', path: '.repo/x/Cargo.toml' });
  assert.deepEqual(await resolveOpenInFiles({ sessionId: 's1', path: 'gone.toml', workspace }, session, files.probe),
    { ok: false, reason: 'missing', message: '工作空间 gmi-ws 里找不到 gone.toml。' });
  assert.deepEqual(await resolveOpenInFiles({ sessionId: 's1', path: '/work/repo/a.ts', workspace }, session, files.probe),
    { ok: false, reason: 'outside', message: '/work/repo/a.ts 不在工作空间 gmi-ws 内。' });
  assert.deepEqual(files.asked, ['workspace-gmi:.repo/x/Cargo.toml', 'workspace-gmi:gone.toml']);
  // The click's session must still be shown: the files panel switches for it.
  assert.deepEqual(await resolveOpenInFiles({ sessionId: 's1', path: 'a.ts', workspace }, undefined, files.probe),
    { ok: false, reason: 'no-session', message: '该会话没有在窗格中打开，无法在文件栏中显示 a.ts。' });
});
