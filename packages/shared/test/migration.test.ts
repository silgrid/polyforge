import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { EXPORT_KIT_FILE, fillExportGuide, INSTALL_KIT_SCRIPT, PACKAGE_FIND } from '../src/index.ts';

test('a guide\'s words take the kit\'s file name and sha256; without a known sha256, the guide\'s own words for it', { timeout: 10_000 }, () => {
  const guide = { sha256: '（新主机第 ① 步显示的 sha256）' };
  assert.equal(fillExportGuide('上传 {file}，核对 {sha256}', guide, { file: 'kit.tar.gz', sha256: 'abc' }), '上传 kit.tar.gz，核对 abc');
  assert.equal(fillExportGuide('{file} {file} {sha256}', guide), `${EXPORT_KIT_FILE} ${EXPORT_KIT_FILE} （新主机第 ① 步显示的 sha256）`);
  assert.equal(fillExportGuide('{file} {sha256}', guide, null), `${EXPORT_KIT_FILE} （新主机第 ① 步显示的 sha256）`);
  assert.equal(fillExportGuide('{sha256}', guide, { sha256: '' }), guide.sha256);
});

test('the install-kit script is one POSIX sh text: it reads the kit from stdin and names its exit codes', { timeout: 10_000 }, () => {
  assert.match(INSTALL_KIT_SCRIPT, /^# Installs the export kit \(a plain tar on stdin/);
  assert.match(INSTALL_KIT_SCRIPT, /tar -xf - -C "\$p\/\$n"/);
  for (const code of [31, 32, 33, 34]) assert.match(INSTALL_KIT_SCRIPT, new RegExp(`exit ${code}\\b`));
  assert.ok(INSTALL_KIT_SCRIPT.endsWith('\n'));
});

test('the package search reaches ten levels (a bare-metal pf\'s scratch/raw seven down) and skips node_modules, .git and .cache (polyforge#319 d)', { timeout: 10_000 }, () => {
  const root = mkdtempSync(join(tmpdir(), 'pf-find-'));
  try {
    const put = (...parts: string[]) => { mkdirSync(join(root, ...parts.slice(0, -1)), { recursive: true }); writeFileSync(join(root, ...parts), ''); return join(root, ...parts); };
    const deep = put('code', 'team', 'ws', 'scratch', 'raw', '20261206T000000Z-v02-export-1a2b3c4d', 'pf-v02-export-20261206T000000Z-1a2b3c4d.tar.gz');
    const ten = put('1', '2', '3', '4', '5', '6', '7', '8', '9', 'pf-v02-export-ten.tar.gz');
    put('1', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'pf-v02-export-eleven.tar.gz');
    for (const skipped of ['node_modules', '.git', '.cache']) put('ws', skipped, `pf-v02-export-${skipped}.tar.gz`);
    put('ws', 'pf-v02-export-a.tar.gz.sha256');
    const found = execFileSync('sh', ['-c', `find "$1" ${PACKAGE_FIND}`, '_', root], { encoding: 'utf8' }).split('\n').filter(Boolean).sort();
    assert.deepEqual(found, [deep, ten].sort());
  } finally { rmSync(root, { recursive: true, force: true }); }
});
