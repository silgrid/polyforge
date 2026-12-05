import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EXPORT_KIT_FILE, fillExportGuide, INSTALL_KIT_SCRIPT } from '../src/index.ts';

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
