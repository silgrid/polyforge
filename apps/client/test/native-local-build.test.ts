import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readLocalDevBuild } from '../src/main/native-local-build.ts';

const packer = fileURLToPath(new URL('../../workstation/bundle/native-package.mjs', import.meta.url));

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

test('the desktop pins the exact validated local archive without using a sidecar', { skip: process.platform !== 'linux' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'native-local-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const selection = { version: '0.3.0-rc.5-local.20261212T0500', platform: 'linux/amd64', minClient: '0.3.0-rc.5' };
  const elf = Buffer.alloc(64);
  elf.set([0x7f, 69, 76, 70, 2, 1, 1]);
  elf.writeUInt16LE(2, 16); elf.writeUInt16LE(62, 18); elf.writeUInt32LE(1, 20);
  async function put(name: string, bytes: string | Buffer) {
    const path = join(dir, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
    return path;
  }
  const stamp = { version: selection.version, commit: 'a'.repeat(40) };
  await put('pf-artifact/pf', `console.log(JSON.stringify(${JSON.stringify(stamp)}));`);
  await put('pf-artifact/workflows/test/workflow.yaml', 'name: test\n');
  await put('pf-artifact/workflows/_shared/example', 'shared');
  for (const skill of ['polyforge', 'output-format']) await put(`pf-artifact/skills/${skill}/SKILL.md`, 'skill');
  await put('pf-artifact/aihub', elf);
  await put('runtime/bin/node', elf);
  await put('runtime/LICENSE', 'license');
  await put('web/index.html', '<html></html>');
  await put('web/assets/test.js', 'void 0');
  const hostop = await put('hostop.mjs', 'export {};');
  const archive = execFileSync(process.execPath, [packer, '--unsigned', '--os', 'linux', '--arch', 'amd64',
    '--version', selection.version, '--min-client', selection.minClient, '--pf-artifact', join(dir, 'pf-artifact'),
    '--aihub-sha256', hash(elf), '--runtime', join(dir, 'runtime'), '--web', join(dir, 'web'),
    '--hostop', hostop, '--out', join(dir, 'out')], { encoding: 'utf8' }).trim();
  await writeFile(archive + '.sha256', 'untrusted fixture sidecar');
  const held = await readLocalDevBuild(archive);
  assert.equal(held.sha256, hash(await readFile(archive)));
  assert.deepEqual(held.selection, selection);
  await rename(archive, join(dir, 'renamed.tar'));
  await assert.rejects(readLocalDevBuild(join(dir, 'renamed.tar')), /无法验证/);
  await writeFile(archive, 'not a native tar');
  await assert.rejects(readLocalDevBuild(archive), /无法验证/);
});
