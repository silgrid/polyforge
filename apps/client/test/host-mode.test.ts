// How this Mac's host runs (main/host-mode.ts, HOST-BACKGROUND polyforge#331): 前台 (the default) or 后台持续运行, saved in
// userData; whether Polyforge opens at login, which only the background mode offers; and what the settings page reads.
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { describeHostMode, HOST_MODE_FILE, hostModeIssue, readHostMode, readLoginItem, saveHostMode, writeLoginItem } from '../src/main/host-mode.ts';

const profile = async (t: { after(fn: () => Promise<void>): void }) => {
  const dir = await mkdtemp(join(tmpdir(), 'host mode '));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

test('the background mode is a 0600 file that reads back; the foreground mode, the default, is no file', { timeout: 10_000 }, async t => {
  const dir = await profile(t);
  const file = join(dir, HOST_MODE_FILE);
  assert.equal(await readHostMode(dir), 'foreground');
  await saveHostMode(dir, 'background');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { schema: 1, mode: 'background' });
  assert.equal(await readHostMode(dir), 'background');
  await saveHostMode(dir, 'foreground');
  assert.deepEqual(await readdir(dir), []);
  assert.equal(await readHostMode(dir), 'foreground');
  await saveHostMode(dir, 'foreground');
});

test('a file that is not a plain 0600 file of this user, or not exactly the background mode, counts as the foreground mode', { timeout: 10_000 }, async t => {
  const dir = await profile(t);
  const file = join(dir, HOST_MODE_FILE);
  await writeFile(file, JSON.stringify({ schema: 1, mode: 'background' }), { mode: 0o644 });
  await chmod(file, 0o644);
  assert.equal(await readHostMode(dir), 'foreground');
  for (const text of ['{', JSON.stringify({ schema: 2, mode: 'background' }), JSON.stringify({ schema: 1, mode: 'Background' }),
    JSON.stringify({ schema: 1, mode: 'background', openAtLogin: true }), JSON.stringify({ schema: 1, mode: 'foreground' })]) {
    await writeFile(file, text, { mode: 0o600 });
    await chmod(file, 0o600);
    assert.equal(await readHostMode(dir), 'foreground', text);
  }
  await rm(file);
  const elsewhere = join(dir, 'elsewhere.json');
  await writeFile(elsewhere, JSON.stringify({ schema: 1, mode: 'background' }), { mode: 0o600 });
  await symlink(elsewhere, file);
  assert.equal(await readHostMode(dir), 'foreground');
});

test('the page may save either mode, and open at login only with the background mode', () => {
  assert.equal(hostModeIssue({ mode: 'foreground', openAtLogin: false }), undefined);
  assert.equal(hostModeIssue({ mode: 'background', openAtLogin: false }), undefined);
  assert.equal(hostModeIssue({ mode: 'background', openAtLogin: true }), undefined);
  assert.equal(hostModeIssue({ mode: 'foreground', openAtLogin: true }), '只有后台持续运行时才能登录时自动打开。');
  for (const value of [undefined, null, 'background', [], { mode: 'background' }, { mode: 'later', openAtLogin: false },
    { mode: 'background', openAtLogin: 'yes' }, { mode: 'background', openAtLogin: false, more: 1 }]) {
    assert.equal(hostModeIssue(value), '运行方式的格式不对。', JSON.stringify(value));
  }
});

test('the page reads the saved mode, the mode the running host started with, and the login item macOS reports', () => {
  assert.deepEqual(describeHostMode('background', 'foreground', { openAtLogin: true, status: 'enabled' }),
    { saved: 'background', effective: 'foreground', openAtLogin: true, loginApproval: false });
  assert.deepEqual(describeHostMode('background', null, { openAtLogin: true, status: 'requires-approval' }),
    { saved: 'background', effective: null, openAtLogin: true, loginApproval: true });
  // Off the Mac (no login items) nothing opens at login.
  assert.deepEqual(describeHostMode('foreground', 'foreground', undefined),
    { saved: 'foreground', effective: 'foreground', openAtLogin: false, loginApproval: false });
});

test('the login item is macOS\'s own: read and written through Electron on the Mac only', () => {
  const written: boolean[] = [];
  const app = {
    getLoginItemSettings: () => ({ openAtLogin: written.at(-1) ?? false, wasOpenedAtLogin: false, status: 'enabled' }),
    setLoginItemSettings: ({ openAtLogin }: { openAtLogin: boolean }) => { written.push(openAtLogin); },
  };
  writeLoginItem(app, true, 'darwin');
  assert.deepEqual(readLoginItem(app, 'darwin'), { openAtLogin: true, wasOpenedAtLogin: false, status: 'enabled' });
  writeLoginItem(app, false, 'linux');
  assert.deepEqual(written, [true]);
  assert.equal(readLoginItem(app, 'linux'), undefined);
  // Electron off the Mac has neither call; one that throws reads as none.
  assert.equal(readLoginItem({}, 'darwin'), undefined);
  writeLoginItem({}, true, 'darwin');
  assert.equal(readLoginItem({ getLoginItemSettings: () => { throw new Error('no'); } }, 'darwin'), undefined);
});
