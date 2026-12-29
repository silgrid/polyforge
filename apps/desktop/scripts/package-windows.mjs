import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { identityFor, isDevClient, validateAppRelease } from './client-identity.mjs';

process.chdir(fileURLToPath(new URL('../', import.meta.url)));
const require = createRequire(import.meta.url);
const { build: pack, Platform, Arch } = require('electron-builder');
const { WineVmManager } = require('app-builder-lib/out/vm/WineVm');
const { UninstallerReader } = require('app-builder-lib/out/targets/nsis/nsisUtil');
// electron-builder runs the half-made installer under wine only to get the uninstaller out; its own reader needs no wine.
WineVmManager.prototype.exec = installer => UninstallerReader.exec(installer, `${installer.slice(0, -'exe'.length)}__uninstaller.exe`);

const { name, version, build } = JSON.parse(readFileSync('package.json', 'utf8'));
const dev = isDevClient(process.env);
const release = validateAppRelease(process.env.PF_APP_RELEASE, dev) ?? version;
const identity = identityFor(dev, build);
const out = resolve(build.directories.output);
const filename = `${name}_${version}_windows_amd64.exe`;
mkdirSync(out, { recursive: true });
const stage = mkdtempSync(join(out, '.windows-package-'));
try {
  execFileSync('npm', ['run', 'build'], { stdio: 'inherit' });
  writeFileSync(join(stage, 'release.json'), JSON.stringify({ version: release }) + '\n');
  await pack({
    publish: 'never', targets: Platform.WINDOWS.createTarget('nsis', Arch.x64),
    config: {
      ...identity, npmRebuild: false, directories: { output: stage },
      // The install directory is named after `name`: without its own, the development client would replace the released one.
      ...(dev && { extraMetadata: { name: `${name}-dev`, productName: identity.productName } }),
      win: { extraResources: [{ from: join(stage, 'release.json'), to: 'release.json' }] },
      nsis: { artifactName: filename, uninstallDisplayName: `${identity.productName} ${release}` },
    },
  });
  renameSync(join(stage, filename), join(out, filename));
  console.log(join(out, filename));
} finally {
  rmSync(stage, { recursive: true, force: true });
}
