// carries: packages/ui/src/kit/workstation-copy.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WORKSTATION_COPY } from '../src/kit/workstation-copy.ts';

test('version-card copy names the dev channel and offers a reinstall sentence', { timeout: 10_000 }, () => {
  const { check, wizard, launcher } = WORKSTATION_COPY;
  assert.equal(check.channelTag('rc'), 'rc 频道');
  assert.equal(check.channelTag('release'), 'release 频道');
  assert.equal(check.channelTag('dev'), '开发频道');
  assert.equal(check.devTag, '开发版');
  assert.equal(check.devSource, '来自开发频道');
  assert.equal('needDevBuild' in launcher.localOp, false);
  assert.equal(wizard.needsReinstall('0.3.0-rc.5'), '主机 0.3.0-rc.5 不是开发版本，需要重装开发版主机。');
  assert.equal(wizard.reinstallHost, '重新安装主机');
});
