// The restricted file tools of both harnesses have one path policy: the file worker's. Claude's broker maps a tool call
// to a worker request by shape alone and asks the worker (`--check`) before it shows an approval; Pi's extension hands
// every call to the worker as it is.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { workspaceAllowed, workspaceRequest } from './claude-workspace-mcp.mjs';

const worker = fileURLToPath(new URL('./workspace-worker.py', import.meta.url));
const python = '/usr/bin/python3';
const protectedPaths = ['../canary', '/outside', '.', '..', 'a//b', 'a\\b', 'a\nb', '.git', 'src/.git/config', '.claude/file', '.pi',
  'nested/.polyforge', '.mcp.json', 'nested/.mcp.json', '.claude.json', 'nested/.claude.json', `${'a/'.repeat(256)}b`];

test('the worker refuses every protected path, .claude.json included, before it opens anything', async () => {
  for (const path of protectedPaths) {
    for (const operation of ['read', 'write'] as const) {
      const request = operation === 'write' ? { operation, path, text: '{}' } : { operation, path };
      assert.equal(await workspaceAllowed('workspace', request), false, `${operation} ${JSON.stringify(path)}`);
    }
    if (path !== '.') assert.equal(await workspaceAllowed('read-only', { operation: 'list', path }), false, `list ${JSON.stringify(path)}`);
  }
  for (const profile of ['read-only', 'workspace'] as const) {
    for (const path of ['.', 'src', 'src/lib']) assert.equal(await workspaceAllowed(profile, { operation: 'list', path }), true);
    assert.equal(await workspaceAllowed(profile, { operation: 'read', path: 'src/.claude.json.txt' }), true);
  }
  assert.equal(await workspaceAllowed('workspace', { operation: 'write', path: 'project/file', text: '' }), true);
  assert.equal(await workspaceAllowed('workspace', { operation: 'write', path: 'file', text: 'x'.repeat(65536) }), true);
  assert.equal(await workspaceAllowed('workspace', { operation: 'write', path: 'file', text: 'x'.repeat(65537) }), false);
  assert.equal(await workspaceAllowed('workspace', { operation: 'write', path: 'file', text: '汉'.repeat(21846) }), false);
  assert.equal(await workspaceAllowed('read-only', { operation: 'write', path: 'file', text: '' }), false);
  // @ts-expect-error a request the broker never builds
  assert.equal(await workspaceAllowed('workspace', { operation: 'run', path: 'file' }), false);
  // @ts-expect-error a profile the broker never runs
  assert.equal(await workspaceAllowed('confirm', { operation: 'read', path: 'file' }), false);
});

test('the Claude broker maps a tool call to a worker request by shape and leaves paths to the worker', () => {
  for (const path of protectedPaths) {
    assert.deepEqual(workspaceRequest('workspace', 'workspace_write', { path, text: '{}' }), { operation: 'write', path, text: '{}' });
  }
  assert.deepEqual(workspaceRequest('read-only', 'workspace_list', { path: '.' }), { operation: 'list', path: '.' });
  assert.deepEqual(workspaceRequest('read-only', 'workspace_read', { path: 'file' }), { operation: 'read', path: 'file' });
  for (const [profile, name, input] of [
    ['workspace', 'workspace_read', { path: 'file', directories: ['/tmp'] }], ['workspace', 'workspace_list', { path: '.', text: '' }],
    ['read-only', 'workspace_write', { path: 'file', text: '' }], ['workspace', 'workspace_write', { path: 'file' }],
    ['workspace', 'workspace_write', { path: 'file', text: 1 }], ['workspace', 'workspace_read', { path: 1 }],
    ['workspace', 'workspace_read', ['file']], ['workspace', 'Read', { path: 'file' }],
  ] as const) assert.equal(workspaceRequest(profile, name, input), undefined, JSON.stringify([profile, name, input]));
});

test('a real worker operation refuses .claude.json, the file Pi\'s restricted tools could read and write before', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-workspace-policy-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'nested'));
  for (const file of ['.claude.json', 'nested/.claude.json']) await writeFile(join(root, file), '{"token":"CLAUDE_STATE_CANARY"}');
  const probe = spawnSync(python, ['-I', '-S', worker, '--probe'], { cwd: root, encoding: 'utf8', timeout: 5000 });
  if (probe.status !== 0 || JSON.parse(probe.stdout || '{}').ok !== true) return t.skip('The Linux file sandbox is unavailable on this host.');
  const run = (profile: string, request: object) => JSON.parse(spawnSync(python, ['-I', '-S', worker, root, profile], {
    input: JSON.stringify(request), cwd: root, encoding: 'utf8', timeout: 5000 }).stdout);
  for (const path of ['.claude.json', 'nested/.claude.json']) {
    assert.deepEqual(run('read-only', { operation: 'read', path }),
      { ok: false, error: 'Use a project-relative path outside reserved configuration paths.' });
    assert.equal(run('workspace', { operation: 'write', path, text: 'overwritten' }).ok, false);
    assert.equal(await readFile(join(root, path), 'utf8'), '{"token":"CLAUDE_STATE_CANARY"}');
  }
});
