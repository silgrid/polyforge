import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { readLocalDevBuild } from '../src/main/native-local-build.ts';
// @ts-expect-error -- The packer's JavaScript verifier has no declarations.
import { nativeTree, requiredFiles } from '../../workstation/bundle/native-layout.mjs';

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

test('the desktop pins the exact validated local archive without using a sidecar', { skip: process.platform !== 'linux' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'native-local-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const selection = { version: '0.3.0-rc.5-local.20261212T0500', platform: 'linux/amd64', minClient: '0.3.0-rc.5' };
  const elf = Buffer.alloc(64);
  elf.set([0x7f, 69, 76, 70, 2, 1, 1]);
  elf.writeUInt16LE(2, 16); elf.writeUInt16LE(62, 18); elf.writeUInt32LE(1, 20);
  const files = new Map<string, { mode: number; size: number; sha256: string }>();
  for (const [name, mode] of Object.entries({ ...requiredFiles, 'web/assets/test.js': 0o644, 'workflows/test/workflow.yaml': 0o644 }) as [string, number][]) {
    if (name === 'manifest.json') continue;
    const bytes = name === '.release.json' ? Buffer.from(JSON.stringify({ ...selection, commit: 'a'.repeat(40) })) :
      ['runtime/bin/node', 'station/aihub/aihub'].includes(name) ? elf : Buffer.from('inert fixture');
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), bytes, { mode });
    files.set(name, { mode, size: bytes.length, sha256: hash(bytes) });
  }
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({ algorithm: 'pf-tree-v1', tree: nativeTree(files),
    files: files.size, expanded: [...files.values()].reduce((sum, item) => sum + item.size, 0) }), { mode: 0o644 });
  const archive = join(dir, `polyforge-host-${selection.version}-linux-amd64.tar`);
  const tar = spawnSync('tar', ['--format=ustar', '-cf', archive, '-C', dir, ...files.keys(), 'manifest.json']);
  assert.equal(tar.status, 0, tar.stderr.toString());
  await writeFile(archive + '.sha256', 'untrusted fixture sidecar');
  const held = await readLocalDevBuild(archive);
  assert.equal(held.sha256, hash(await readFile(archive)));
  assert.deepEqual(held.selection, selection);
  await rename(archive, join(dir, 'renamed.tar'));
  await assert.rejects(readLocalDevBuild(join(dir, 'renamed.tar')), /无法验证/);
  await writeFile(archive, 'not a native tar');
  await assert.rejects(readLocalDevBuild(archive), /无法验证/);
});
