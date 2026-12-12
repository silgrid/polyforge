// The Mac app's login item (main/host-mode.ts).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readLoginItem, writeLoginItem } from '../src/main/host-mode.ts';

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
