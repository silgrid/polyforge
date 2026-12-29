// carries: apps/desktop/src/main/private-file.ts, packages/kernel/src/atomicfile/index.ts
import assert from 'node:assert/strict';
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { Stats } from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { DEV_APP_ID, DEV_PRODUCT_NAME } from '../scripts/client-identity.mjs';
import { readChannelChoice, saveChannelChoice } from '../src/main/channel.ts';
import { importFromPolyforge } from '../src/main/import-polyforge.ts';
import { RemoteWorkstations } from '../src/main/remote-workstations.ts';
import { SshStore } from '../src/main/ssh-identity.ts';
import { readThemeSource, writeThemeSource } from '../src/main/theme-source-cache.ts';

if (process.platform !== 'win32') {
  const { open, lstat } = fsp, { fsyncSync } = fs, platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const asOnWindows = (st: Stats) => Object.assign(st, { mode: (st.mode & ~0o777) | 0o666, uid: 0 });
  const refuseDirectory = (st: Stats) => {
    if (st.isDirectory()) throw Object.assign(new Error('EPERM: operation not permitted, fsync'), { code: 'EPERM' });
  };
  before(() => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    fsp.lstat = (async (path: string) => asOnWindows(await lstat(path))) as typeof lstat;
    fsp.open = async (...args) => {
      const file = await open(...args), stat = file.stat.bind(file), sync = file.sync.bind(file);
      return Object.assign(file, {
        stat: async () => asOnWindows(await stat()),
        sync: async () => { refuseDirectory(await stat()); await sync(); },
      });
    };
    fs.fsyncSync = fd => { refuseDirectory(fs.fstatSync(fd)); fsyncSync(fd); };
    syncBuiltinESMExports();
  });
  after(() => {
    Object.defineProperty(process, 'platform', platform);
    Object.assign(fsp, { open, lstat });
    fs.fsyncSync = fsyncSync;
    syncBuiltinESMExports();
  });
}

function profile(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), 'pf-windows-files-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function addOffice(userData: string) {
  const store = new RemoteWorkstations(userData);
  assert.deepEqual(await store.load(), {});
  const added = await store.add({ name: '办公室', origin: 'https://office.example.com:8443', key: '密钥 one' });
  assert.ok(added.ok, JSON.stringify(added));
  return added.record;
}

async function assertOffice(userData: string, office: Awaited<ReturnType<typeof addOffice>>) {
  const store = new RemoteWorkstations(userData);
  assert.deepEqual(await store.load(), {});
  assert.deepEqual(store.list(), [office]);
  assert.equal(await store.readKey(office.id), '密钥 one');
}

test('a host added on Windows is there with its key after a restart', async t => {
  const dir = profile(t);
  await assertOffice(dir, await addOffice(dir));
});

test('the SSH key made on Windows is the same one after a restart', async t => {
  const dir = profile(t);
  const made = await new SshStore(dir).appKey();
  assert.deepEqual(await new SshStore(dir).appKey(), made);
});

test('the update channel and the theme chosen on Windows are read back', async t => {
  const dir = profile(t);
  await saveChannelChoice(dir, 'release');
  assert.equal(readChannelChoice(dir), 'release');
  writeThemeSource(dir, 'dark');
  assert.equal(readThemeSource(dir), 'dark');
});

test('the development app on Windows imports the hosts and the SSH key of Polyforge', async t => {
  const appData = profile(t);
  const source = join(appData, 'Polyforge'), userData = join(appData, DEV_PRODUCT_NAME);
  mkdirSync(source);
  const office = await addOffice(source);
  const key = await new SshStore(source).appKey();
  const imported = await importFromPolyforge({ appData, userData });
  assert.ok(imported.ok, JSON.stringify(imported));
  await assertOffice(userData, office);
  assert.deepEqual(await new SshStore(userData).appKey(), key);
});

test('the taskbar identity of each app is the appId its installer writes into the shortcuts', () => {
  const text = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const ids = /app\.setAppUserModelId\(devClient \? '([^']+)' : '([^']+)'\)/.exec(text('../src/main/index.ts'));
  assert.deepEqual(ids?.slice(1), [DEV_APP_ID, JSON.parse(text('../package.json')).build.appId]);
});
