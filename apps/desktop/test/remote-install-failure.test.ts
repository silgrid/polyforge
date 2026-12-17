// carries: apps/desktop/src/main/remote-install.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import { nativeFailure } from '../src/main/remote-install.ts';
import { NativeClientError, type NativeHostErrorCode } from '../src/shared/native-remote.ts';

function capturing(run: () => void) {
  const logs: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { logs.push(args); };
  try { run(); } finally { console.error = original; }
  return logs;
}

test('native host failures map each cause to its own sentence and log the raw error with context', () => {
  const codes: NativeHostErrorCode[] = ['fetch', 'digest', 'layout', 'prepare-exit', 'launch-exit',
    'ssh-closed', 'ssh-timeout'];
  const errors = codes.map(code => new NativeClientError(`raw ${code}`, undefined, code));
  const logs = capturing(() => {
    const messages = new Set<string>();
    codes.forEach((code, index) => {
      const result = nativeFailure(errors[index], `nativeAction:${code}`);
      assert.equal(result.ok, false);
      assert.equal(result.code, 'remote-failed');
      assert.equal(result.message, WORKSTATION_COPY.install.nativeError[code]);
      assert.notEqual(result.message, '原生主机操作未收到确认；请重新连接并查看进度。');
      messages.add(result.message);
    });
    assert.equal(messages.size, codes.length);
  });
  assert.equal(logs.length, codes.length);
  assert.deepEqual(logs[0]?.slice(0, 2), ['Native host operation failed (nativeAction:fetch):', errors[0]]);
});

test('SSH disconnects, timeouts, aborted commands and unknown errors get distinct sentences', () => {
  const cases: [unknown, string][] = [
    [new Error('The SSH connection is closed.'), 'ssh-closed'],
    [Object.assign(new Error('lost'), { code: 'ssh-closed' }), 'ssh-closed'],
    [Object.assign(new Error('SSH argv command did not report an exit code.'), { code: 'ssh-closed' }), 'ssh-closed'],
    [Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }), 'ssh-closed'],
    [new Error('Request aborted by reconnection'), 'ssh-closed'],
    [new Error('SSH argv command timed out.'), 'ssh-timeout'],
    [Object.assign(new Error('deadline'), { code: 'ssh-timeout' }), 'ssh-timeout'],
    [Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }), 'ssh-timeout'],
  ];
  capturing(() => {
    for (const [error, key] of cases) {
      const result = nativeFailure(error, 'nativeUpdate');
      assert.equal(result.ok, false);
      assert.equal(result.message, WORKSTATION_COPY.install.nativeError[key]);
    }
    assert.equal(nativeFailure(new Error('something else entirely'), 'nativeUpdate').message, '服务器上的命令执行失败。');
  });
});

test('a native error without a mapped code keeps its own sentence and not-installed reason', () => {
  capturing(() => {
    assert.equal(nativeFailure(new NativeClientError('主机预检未通过，请重新检查。'), 'nativeAction:start').message,
      '主机预检未通过，请重新检查。');
    assert.deepEqual(nativeFailure(new NativeClientError(WORKSTATION_COPY.check.notInstalled, 'not-installed'), 'nativeAction:status'),
      { ok: false, code: 'remote-failed', message: WORKSTATION_COPY.check.notInstalled, reason: 'not-installed' });
    assert.deepEqual(nativeFailure(new NativeClientError(WORKSTATION_COPY.wizard.rootInstallBlocked, 'root-install'), 'nativeAction:status'),
      { ok: false, code: 'remote-failed', message: WORKSTATION_COPY.wizard.rootInstallBlocked, reason: 'root-install' });
  });
});

test('a failure after the intent is written reports that the operation is unconfirmed', () => {
  capturing(() => {
    const raw = Object.assign(new Error('SSH connection lost'), { intentWritten: true as const });
    assert.equal(nativeFailure(raw, 'nativeUpdate').message, '原生主机操作未收到确认；请重新连接并查看进度。');
  });
});
