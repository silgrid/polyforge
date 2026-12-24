// carries: apps/station/src/faces/files.ts packages/files/src/workspace-shell.ts cmd/pf-pty/main_darwin.go
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WorkspaceShell } from '../../src/faces/files.ts';

const mac = process.platform === 'darwin';
const size = { cols: 78, rows: 23 };
const status = (code: number) => ({ httpStatus: code });

test('native shell uses the bundled helper with pinned cwd, allowlisted env and terminal frames', {
  skip: !mac && process.platform !== 'linux', timeout: 30_000,
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'darwin-shell-')));
  const home = join(root, 'home');
  const workspace = join(root, 'registered');
  const session = join(workspace, 'session');
  const folder = join(session, 'sub');
  const pty = join(root, 'bin/pf-pty');
  await mkdir(join(home, '.local/bin'), { recursive: true });
  await mkdir(folder, { recursive: true });
  await mkdir(join(root, 'bin'));
  await writeFile(join(home, '.local/bin/git'), '#!/bin/sh\nexit 128\n', { mode: 0o700 });
  await writeFile(join(home, '.bashrc'), "export PATH=/owner-bin:$PATH\nalias owner_rc='echo OWNER_RC_OK'\n");
  const options = { sessionRoot: () => workspace, darwinPty: pty };
  const shells = new WorkspaceShell(home, token => token === 'owner', options);
  const env = { HOME: home, PF_STATION_PASSWORD: 'fixture-not-inherited', XDG_CONFIG_HOME: join(home, '.config') };
  const saved = Object.keys(env).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  t.after(async () => {
    await shells.close();
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  if (!mac) t.mock.property(process, 'platform', 'darwin');

  let output = '';
  const ended = Promise.withResolvers<void>();
  const events: unknown[] = [];
  const sink = { send(event: Record<string, unknown>) {
    if (event.type === 'output') output += Buffer.from(event.data as string, 'base64').toString('utf8');
    else events.push(event);
    return true;
  }, throttle() {}, end: () => ended.resolve() };
  const open = (cwd: string | undefined, path?: string) => shells.open(sink, 'owner', cwd, size, path);
  assert.throws(() => shells.open(sink, 'other', session, size), status(401));
  assert.throws(() => open(session), status(503));

  if (mac) {
    execFileSync('go', ['build', '-o', pty, './cmd/pf-pty'], {
      cwd: fileURLToPath(new URL('../../../..', import.meta.url)), env: { ...process.env, GOWORK: 'off', CGO_ENABLED: '0' },
    });
    // The target of an intermediate folder symlink is still within the session, but it is not a folder choice.
    await symlink(folder, join(session, 'alias'));
    await mkdir(join(folder, 'inner'));
    assert.throws(() => open(session, 'alias/inner'), status(404));
  } else {
    // Stand-in checks the spawn contract, not Darwin open flags or terminal ioctls.
    await writeFile(pty, `#!${process.execPath}
const fs = require('node:fs');
const [flag, cols, rows, bash, ...args] = process.argv.slice(2);
require('node:assert/strict').deepEqual([flag, cols, rows, bash], ['--cwd-fd=3', '78', '23', '/bin/bash']);
const read = require('node:readline').createInterface({input: process.stdin});
read.once('line', line => {
  require('node:assert/strict').deepEqual(JSON.parse(line), {type:'resize', cols:90, rows:33});
  read.once('line', line => {
    const {type,data} = JSON.parse(line);
    require('node:assert/strict').equal(type, 'input');
    const result = require('node:child_process').spawnSync(bash, args, {
      cwd: fs.readlinkSync('/proc/self/fd/3'), input: Buffer.from(data, 'base64'),
    });
    process.stdout.write(result.stdout);
    read.close();
    process.stdin.destroy();
    process.exitCode = result.status;
  });
});
`, { mode: 0o700 });
  }

  assert.throws(() => open(root), status(403));
  assert.throws(() => open(session, '../sub'), status(400));
  assert.throws(() => open(session, 'missing'), status(404));
  const id = open(session, 'sub');
  assert.deepEqual(events, [{ type: 'ready', terminal: id, offset: 0 }]);
  shells.write(id, 'owner', { type: 'resize', cols: 90, rows: 33 });
  shells.write(id, 'owner', { type: 'input', data: `owner_rc\nalias ls\nprintf 'START=%s HOME=%s SECRET=%s CONFIG=%s PATH=%s\\n' "$PWD" "$HOME" "$PF_STATION_PASSWORD" "$XDG_CONFIG_HOME" "$PATH"\n${mac ? 'stty size\n' : ''}exit 17\n` });
  await ended.promise;
  assert.deepEqual(events.at(-1), { type: 'exit', code: 17, reason: 'exited' });
  const lines = output.replaceAll('\r', '').split('\n');
  assert.ok(lines.includes('OWNER_RC_OK'), output);
  assert.ok(lines.includes("alias ls='ls -G'"), output);
  assert.ok(lines.includes(`START=${folder} HOME=${home} SECRET= CONFIG=${join(home, '.config')} PATH=${join(home, '.local/bin')}:/opt/homebrew/bin:${join(root, 'bin')}:/usr/local/bin:/usr/bin:/bin`), output);
  if (mac) assert.ok(lines.includes('33 90'), output);
});
