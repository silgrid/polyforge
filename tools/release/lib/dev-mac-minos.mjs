#!/usr/bin/env node
// Prints LSMinimumSystemVersion of the Polyforge Dev.app inside a DMG.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { extractDmg } from './client-package-check.mjs';

function minimumVersion(dmg, tools) {
  const work = mkdtempSync(join(tmpdir(), 'pf-dev-macos-'));
  try {
    const { root, cleanup } = extractDmg(dmg, tools, work);
    try {
      return execFileSync('python3', ['-I', '-c',
        'import plistlib,sys; print(plistlib.load(open(sys.argv[1],"rb"))["LSMinimumSystemVersion"])',
        join(root, 'Polyforge Dev.app', 'Contents', 'Info.plist')], { encoding: 'utf8' }).trim();
    } finally { cleanup(); }
  } finally { rmSync(work, { recursive: true, force: true }); }
}

try {
  const { values } = parseArgs({ options: { dmg: { type: 'string' }, tools: { type: 'string', default: '' } } });
  if (!values.dmg) throw new Error('usage: dev-mac-minos.mjs --dmg DMG [--tools DIR]');
  const version = minimumVersion(values.dmg, values.tools);
  if (!/^\d+(\.\d+){0,2}$/.test(version)) throw new Error(`invalid LSMinimumSystemVersion ${JSON.stringify(version)}`);
  process.stdout.write(version + '\n');
} catch (error) { console.error(`dev-mac-minos: ${error.message}`); process.exitCode = 1; }
