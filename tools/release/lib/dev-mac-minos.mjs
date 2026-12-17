#!/usr/bin/env node
// Reads LSMinimumSystemVersion from Polyforge Dev.app inside a DMG: hdiutil on macOS, dmg/hfsplus tools otherwise.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const fail = message => { throw new Error(message); };

function readPlistVersion(file) {
  return execFileSync('python3', ['-I', '-c',
    'import plistlib,sys; print(plistlib.load(open(sys.argv[1],"rb"))["LSMinimumSystemVersion"])', file],
  { encoding: 'utf8' }).trim();
}

function extractInfo(dmg, tools) {
  const work = mkdtempSync(join(tmpdir(), 'pf-dev-macos-'));
  const root = join(work, 'root');
  try {
    if (process.platform === 'darwin') {
      const mnt = join(work, 'mnt');
      execFileSync('/usr/bin/hdiutil', ['attach', '-quiet', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mnt, dmg], { stdio: 'ignore' });
      try { return readPlistVersion(join(mnt, 'Polyforge Dev.app', 'Contents', 'Info.plist')); }
      finally { execFileSync('/usr/bin/hdiutil', ['detach', '-quiet', mnt], { stdio: 'ignore' }); }
    }
    const dmgTool = join(tools, 'dmg'), hfs = join(tools, 'hfsplus');
    if (!existsSync(dmgTool) || !existsSync(hfs)) fail(`DMG tools missing in ${tools} (dmg, hfsplus)`);
    const image = join(work, 'volume.hfs');
    execFileSync(dmgTool, ['extract', dmg, image], { stdio: 'ignore' });
    mkdirSync(root);   // hfsplus extractall chdirs into its target
    execFileSync(hfs, ['--symlinks=clone_link', image, 'extractall', '/', root], { stdio: 'ignore' });
    return readPlistVersion(join(root, 'Polyforge Dev.app', 'Contents', 'Info.plist'));
  } finally { rmSync(work, { recursive: true, force: true }); }
}

try {
  const { values } = parseArgs({ options: { dmg: { type: 'string' }, tools: { type: 'string', default: '' } } });
  if (!values.dmg) fail('usage: dev-mac-minos.mjs --dmg DMG [--tools DIR]');
  const version = extractInfo(values.dmg, values.tools);
  if (!/^\d+(\.\d+){0,2}$/.test(version)) fail(`invalid LSMinimumSystemVersion ${JSON.stringify(version)}`);
  process.stdout.write(version + '\n');
} catch (error) { console.error(`dev-mac-minos: ${error.message}`); process.exitCode = 1; }
