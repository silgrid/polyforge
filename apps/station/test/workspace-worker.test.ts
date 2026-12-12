import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../adapters/workspace-worker.py', import.meta.url));
const python = '/usr/bin/python3';
test('the isolated file worker enforces project-scoped read-only and write policies', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'polyforge-file-sandbox-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  const sibling = join(root, 'sibling');
  await mkdir(project);
  await mkdir(sibling);
  const external = join(sibling, 'outside.txt');
  await writeFile(external, 'fixture secret');
  await writeFile(join(project, 'code.txt'), 'workspace contents');
  await mkdir(join(project, '.git'));
  await writeFile(join(project, '.git', 'config'), 'protected directory');
  await writeFile(join(project, '.mcp.json'), '{}');
  await symlink(external, join(project, 'symlink'));
  await symlink(sibling, join(project, 'directory-link'));
  await link(external, join(project, 'hardlink'));
  const sp = spawnSync(python, ['-I', '-S', script, '--probe'], { cwd: project, encoding: 'utf8', timeout: 5000 });
  if (sp.error || sp.status !== 0 || !sp.stdout || JSON.parse(sp.stdout).ok !== true) {
    t.skip('The Linux file sandbox is unavailable on this host.');
    return;
  }
  function operation(profile: string, mode: string, path: string, text?: string, cwd = project) {
    const child = spawnSync(python, ['-I', '-S', script, cwd, profile], {
      input: JSON.stringify({ operation: mode, path, text }), cwd: project, encoding: 'utf8', timeout: 5000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0);
    return JSON.parse(child.stdout);
  }
  assert.equal(operation('read-only', 'read', 'code.txt').text, 'workspace contents');
  assert.equal(operation('read-only', 'write', 'code.txt', 'forbidden').ok, false);
  assert.equal(operation('workspace', 'write', 'code.txt', 'updated').ok, true);
  assert.equal(await readFile(join(project, 'code.txt'), 'utf8'), 'updated');
  assert.equal(operation('workspace', 'write', 'new.txt', 'new').ok, true);
  assert.equal(await readFile(join(project, 'new.txt'), 'utf8'), 'new');
  for (const path of ['../sibling/outside.txt', external, 'symlink', 'directory-link/outside.txt', 'hardlink', '.git/config', '.mcp.json']) {
    assert.equal(operation('workspace', 'read', path).ok, false, path);
    assert.equal(operation('workspace', 'write', path, 'forbidden').ok, false, path);
  }
  assert.equal(await readFile(external, 'utf8'), 'fixture secret');
  const list = operation('workspace', 'list', '.').text.split('\n');
  assert.deepEqual(new Set(list), new Set(['code.txt', 'new.txt']));
  assert.equal(operation('workspace', 'run', 'code.txt').ok, false);
  assert.equal(operation('workspace', 'fetch', 'code.txt').ok, false);
  assert.equal(operation('workspace', 'read', 'outside.txt', undefined, join(project, 'directory-link')).ok, false);
});
