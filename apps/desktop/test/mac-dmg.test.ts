// carries: apps/desktop/scripts/mac-dmg.mjs, apps/desktop/scripts/package-mac.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildDmg, dmgContents, dmgTools, sameTree, treeOf } from '../scripts/mac-dmg.mjs';

const packageMac = fileURLToPath(new URL('../scripts/package-mac.mjs', import.meta.url));
// Linux builds the DMG with the libdmg-hfsplus tools (PF_DMG_TOOLS, README「macOS Apple Silicon」); macOS with hdiutil.
const realTools = process.platform === 'darwin' || process.env.PF_DMG_TOOLS;
const needsTools = realTools ? false : 'needs PF_DMG_TOOLS (dmg, hfsplus, mkfs.hfsplus) on Linux';

function scratch(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pf-mac-dmg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function file(path: string, body: string | Buffer, mode = 0o644) {
  writeFileSync(path, body);
  chmodSync(path, mode);
}

/** A small signed-bundle look-alike: executables, framework symlinks, a name with a space, an empty and a multi-MiB file. */
function fakeApp(root: string) {
  const app = join(root, 'Polyforge.app');
  const fw = join(app, 'Contents', 'Frameworks', 'Electron Framework.framework');
  for (const dir of ['Contents/MacOS', 'Contents/Resources/app', 'Contents/_CodeSignature']) mkdirSync(join(app, dir), { recursive: true });
  mkdirSync(join(fw, 'Versions', 'A'), { recursive: true });
  file(join(app, 'Contents', 'Info.plist'), '<plist version="1.0"><dict/></plist>\n');
  file(join(app, 'Contents', 'MacOS', 'Polyforge'), '#!/bin/sh\necho polyforge\n', 0o755);
  file(join(app, 'Contents', '_CodeSignature', 'CodeResources'), 'sealed\n');
  file(join(app, 'Contents', 'Resources', 'with space.txt'), 'space\n');
  file(join(app, 'Contents', 'Resources', 'empty'), '');
  file(join(app, 'Contents', 'Resources', 'app', 'large.bin'), randomBytes(3 * 1024 * 1024 + 17));
  file(join(fw, 'Versions', 'A', 'Electron Framework'), randomBytes(4096), 0o755);
  symlinkSync('A', join(fw, 'Versions', 'Current'));
  symlinkSync('Versions/Current/Electron Framework', join(fw, 'Electron Framework'));
  return app;
}

test('the DMG holds Polyforge.app byte for byte (modes and symlinks too) beside an Applications link', { skip: needsTools }, t => {
  const dir = scratch(t);
  const app = fakeApp(join(dir, 'in'));
  const tools = dmgTools(process.env, process.platform);
  const out = join(dir, 'Polyforge.dmg');
  buildDmg({ app, out, volume: 'Polyforge', tools, work: join(dir, 'work') });
  const bytes = readFileSync(out);
  // UDIF: the last 512 bytes are the koly trailer.
  assert.equal(bytes.subarray(bytes.length - 512, bytes.length - 508).toString('latin1'), 'koly');
  const contents = dmgContents({ dmg: out, tools, work: join(dir, 'check') });
  assert.deepEqual(contents, [...treeOf(app, 'Polyforge.app'), 'Applications\tl /Applications'].sort());
  assert.ok(contents.includes('Polyforge.app/Contents/Frameworks/Electron Framework.framework/Versions/Current\tl A'));
  assert.ok(contents.includes('Polyforge.app/Contents/Frameworks/Electron Framework.framework/Electron Framework\tl Versions/Current/Electron Framework'));
  assert.ok(contents.some(line => /^Polyforge\.app\/Contents\/MacOS\/Polyforge\tf 0o755 [0-9a-f]{64}$/.test(line)));
  assert.throws(() => buildDmg({ app, out, volume: 'Polyforge', tools, work: join(dir, 'again') }), /exists/);
});

test('a tree that differs in a byte, a mode or a link is named, not passed', t => {
  const dir = scratch(t);
  const app = fakeApp(join(dir, 'a'));
  const copy = join(dir, 'b', 'Polyforge.app');
  cpSync(app, copy, { recursive: true, verbatimSymlinks: true });
  sameTree(treeOf(copy, 'Polyforge.app'), treeOf(app, 'Polyforge.app'), 'the copy');
  file(join(copy, 'Contents', 'Info.plist'), '<plist version="1.0"><dict></dict></plist>\n');
  assert.throws(() => sameTree(treeOf(copy, 'Polyforge.app'), treeOf(app, 'Polyforge.app'), 'the copy'),
    /the copy differs from the app: .*Polyforge\.app\/Contents\/Info\.plist/);
  cpSync(join(app, 'Contents', 'Info.plist'), join(copy, 'Contents', 'Info.plist'));
  chmodSync(join(copy, 'Contents', 'MacOS', 'Polyforge'), 0o644);
  assert.throws(() => sameTree(treeOf(copy, 'Polyforge.app'), treeOf(app, 'Polyforge.app'), 'the copy'), /Contents\/MacOS\/Polyforge/);
});

test('a DMG whose app is not the zip\'s is refused', { skip: needsTools }, t => {
  const dir = scratch(t);
  const app = fakeApp(join(dir, 'in'));
  const tools = dmgTools(process.env, process.platform);
  const out = join(dir, 'Polyforge.dmg');
  buildDmg({ app, out, volume: 'Polyforge', tools, work: join(dir, 'work') });
  file(join(app, 'Contents', 'Resources', 'empty'), 'no longer empty');
  assert.throws(() => sameTree(dmgContents({ dmg: out, tools, work: join(dir, 'check') }),
    [...treeOf(app, 'Polyforge.app'), 'Applications\tl /Applications'].sort(), 'the DMG'), /the DMG differs from the app: .*Resources\/empty/);
});

test('Linux needs PF_DMG_TOOLS: a directory with executable dmg, hfsplus and mkfs.hfsplus', () => {
  assert.throws(() => dmgTools({}, 'linux'), /PF_DMG_TOOLS/);
  assert.throws(() => dmgTools({ PF_DMG_TOOLS: '/nonexistent' }, 'linux'), /PF_DMG_TOOLS.*dmg/);
  assert.deepEqual(dmgTools({}, 'darwin'), { kind: 'hdiutil' });
});

/** package-mac.mjs --preflight in a throwaway client directory (package.json only; release/ as given). */
function preflight(t: test.TestContext, env: Record<string, string>, existing: string[] = []) {
  const dir = scratch(t);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '0.3.0', build: { productName: 'Polyforge' } }));
  if (existing.length) mkdirSync(join(dir, 'release'));
  for (const name of existing) writeFileSync(join(dir, 'release', name), '');
  const child = spawnSync(process.execPath, [packageMac, '--preflight'], {
    cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', RCODESIGN: '/bin/true', ...env },
  });
  return { status: child.status, out: child.stdout + child.stderr };
}

function fakeTools(t: test.TestContext) {
  const dir = scratch(t);
  for (const name of ['dmg', 'hfsplus', 'mkfs.hfsplus']) file(join(dir, name), '#!/bin/sh\nexit 0\n', 0o755);
  return dir;
}

test('packaging names the DMG beside the zip and refuses to overwrite it', { skip: process.platform !== 'linux' && 'Linux packaging path' }, t => {
  const missing = preflight(t, {});
  assert.equal(missing.status, 1, missing.out);
  assert.match(missing.out, /PF_DMG_TOOLS/);
  const tools = fakeTools(t);
  const ok = preflight(t, { PF_DMG_TOOLS: tools });
  assert.equal(ok.status, 0, ok.out);
  assert.match(ok.out, /^Preflight OK: polyforge-client_0\.3\.0_mac_arm64-adhoc\.zip, polyforge-client_0\.3\.0_mac_arm64-adhoc\.dmg$/m);
  for (const name of ['polyforge-client_0.3.0_mac_arm64-adhoc.dmg', 'polyforge-client_0.3.0_mac_arm64-adhoc.dmg.sha256']) {
    const taken = preflight(t, { PF_DMG_TOOLS: tools }, [name]);
    assert.notEqual(taken.status, 0, taken.out);
    assert.match(taken.out, new RegExp(`Refusing to overwrite release/${name.replaceAll('.', '\\.')}`));
  }
});


test('packaging validates PF_APP_RELEASE for channel and development builds', { skip: process.platform !== 'linux' && 'Linux packaging path' }, t => {
  const tools = fakeTools(t);
  const okDev = preflight(t, { PF_DMG_TOOLS: tools, PF_CLIENT_DEV: '1', PF_APP_RELEASE: '0.3.0-dev.20261217.1' });
  assert.equal(okDev.status, 0, okDev.out);
  const badDev = preflight(t, { PF_DMG_TOOLS: tools, PF_CLIENT_DEV: '1', PF_APP_RELEASE: '0.3.0' });
  assert.notEqual(badDev.status, 0);
  assert.match(badDev.out, /PF_APP_RELEASE must be a development version/);
  const badChannel = preflight(t, { PF_DMG_TOOLS: tools, PF_APP_RELEASE: '0.3.0-beta.1' });
  assert.notEqual(badChannel.status, 0);
  assert.match(badChannel.out, /PF_APP_RELEASE must be a release version/);
});
