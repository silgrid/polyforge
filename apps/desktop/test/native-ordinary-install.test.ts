// carries: apps/desktop/src/main/native-ordinary-install.ts
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { rootSetupArgv, runSudo, uninstallProgram } from '../src/main/native-ordinary-install.ts';
import type { ExecResult, HostOpTransport } from '../src/main/hostop-transport.ts';

const sudo = ['/usr/bin/env', 'LC_ALL=C', '/usr/bin/sudo'];
function host(free: boolean, reply: ExecResult = { code: 0, stdout: '', stderr: '' }) {
  const calls: { argv: string[]; stdin: string | null }[] = [];
  const transport: HostOpTransport = {
    async exec(argv, stdin) {
      calls.push({ argv: [...argv], stdin });
      if (argv.at(-1) === 'true') return { code: free ? 0 : 1, stdout: '', stderr: free ? '' : 'sudo: a password is required\n' };
      return reply;
    },
  };
  return { transport, calls };
}

test('passwordless sudo is probed first and then used without input', async () => {
  const { transport, calls } = host(true);
  await runSudo(transport, uninstallProgram, 'unused-secret');
  assert.deepEqual(calls, [{ argv: [...sudo, '-n', 'true'], stdin: null }, { argv: [...sudo, '-n', '--', ...uninstallProgram], stdin: null }]);
});

test('a password goes only to stdin, and its three outcomes read as ok, retype, or a retryable reason', async () => {
  await assert.rejects(runSudo(host(false).transport, uninstallProgram), /需要 sudo 密码/);
  const { transport, calls } = host(false);
  await runSudo(transport, uninstallProgram, 'fixture-secret');
  assert.deepEqual(calls[1], { argv: [...sudo, '-k', '-S', '-p', '', '--', ...uninstallProgram], stdin: 'fixture-secret\n' });
  assert.equal(calls.some(call => call.argv.includes('fixture-secret')), false);
  await assert.rejects(runSudo(host(false, { code: 1, stdout: '', stderr: 'Sorry, try again.\nsudo: no password was provided\n' }).transport,
    uninstallProgram, 'wrong'), /密码错误/);
  await assert.rejects(runSudo(host(false, { code: 2, stdout: '', stderr: 'systemctl: unit busy\n' }).transport, uninstallProgram, 'fixture-secret'),
    /退出码 2）：systemctl: unit busy。可以重试/);
});

test('root setup runs only the copied archive whose digest matches', { skip: process.platform !== 'linux' }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'root-setup-argv-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const content = join(dir, 'content'), stage = join(dir, 'stage'), seen = join(dir, 'seen');
  mkdirSync(join(content, 'runtime/bin'), { recursive: true });
  mkdirSync(join(content, 'hostop'));
  writeFileSync(join(content, 'runtime/bin/node'), `#!/bin/sh\necho "$@" > '${seen}'\n`);
  chmodSync(join(content, 'runtime/bin/node'), 0o755);
  writeFileSync(join(content, 'hostop/hostop.mjs'), '');
  const archive = join(dir, 'polyforge-host.tar');
  assert.equal(spawnSync('tar', ['-cf', archive, '-C', content, 'runtime/bin/node', 'hostop/hostop.mjs']).status, 0);
  const sha256 = createHash('sha256').update(readFileSync(archive)).digest('hex');
  const run = (digest: string) => {
    const argv = rootSetupArgv(archive, digest, 'installer');
    argv[2] = argv[2]!.replace('d=/var/lib/polyforge/root-setup', `d='${stage}'`);
    return spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8' }).status;
  };
  assert.notEqual(run('0'.repeat(64)), 0);
  assert.equal(existsSync(seen), false);
  assert.equal(run(sha256), 0);
  assert.match(readFileSync(seen, 'utf8'), new RegExp(`^${stage}/hostop/hostop\\.mjs root-setup --account installer --remote\\n$`));
});
