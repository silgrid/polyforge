import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KIRI_ARCHIVE, KIRI_VERSION, MIN_BASE_LEVEL } from '../src/main/kiri-pin.mjs';
import { buildDmg, dmgContents, dmgTools, fileSha256, sameTree, treeOf } from './mac-dmg.mjs';

const run = (command, args) => execFileSync(command, args, { stdio: 'inherit' });
const [mode, ...extraArgs] = process.argv.slice(2);
if (extraArgs.length || (mode && mode !== '--preflight')) throw new Error('Usage: node scripts/package-mac.mjs [--preflight]');

const macOS = process.platform === 'darwin';
const rcodesign = process.env.RCODESIGN;
const identity = process.env.PF_CLIENT_SIGN_IDENTITY?.toUpperCase();
const notaryProfile = process.env.APPLE_KEYCHAIN_PROFILE;
if (notaryProfile && !identity) throw new Error('APPLE_KEYCHAIN_PROFILE requires PF_CLIENT_SIGN_IDENTITY.');
if (identity) {
  if (!/^[0-9A-F]{40}$/.test(identity)) {
    throw new Error('PF_CLIENT_SIGN_IDENTITY must be the 40-digit SHA-1 fingerprint of a Developer ID Application certificate.');
  }
  if (!macOS) throw new Error('Developer ID packaging requires macOS.');
  const identities = execFileSync('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' });
  if (!identities.split('\n').some(line => line.trim().match(/^\d+\) ([0-9A-F]{40}) "Developer ID Application: /)?.[1] === identity)) {
    throw new Error('PF_CLIENT_SIGN_IDENTITY did not match a valid Developer ID Application identity in the Keychain search list.');
  }
  if (notaryProfile) {
    run('/usr/bin/xcrun', ['--find', 'notarytool']);
    run('/usr/bin/xcrun', ['--find', 'stapler']);
  }
}
if (!macOS && (process.platform !== 'linux' || !rcodesign)) {
  console.error('Run on macOS or set RCODESIGN to a verified Linux rcodesign executable. See README.md.');
  process.exit(1);
}

if (!macOS) accessSync(resolve(rcodesign), constants.X_OK);
// The DMG beside the zip (mac-dmg.mjs): hdiutil on macOS, PF_DMG_TOOLS on Linux.
const dmgTool = dmgTools(process.env, process.platform);

// The local host's files: start.mjs and the Kiri runtime, with release.json naming this release (the version the menu's
// 「检查更新…」 compares, src/main/channel.ts appRelease) and the lowest base level the app runs (kiri-pin.mjs). No host
// image (MACSPLIT, dev.31): the app downloads the channel's base/arm64 on its first start and on 「升级镜像」
// (src/main/host-base.ts), and the seedless image downloads the channel's Bundle in turn, so the first launch needs the
// network. Without PF_KIRI_RUNTIME_ARCHIVE and PF_APP_RELEASE the package has no local host.
const runtimeArchive = process.env.PF_KIRI_RUNTIME_ARCHIVE;
const appRelease = process.env.PF_APP_RELEASE;
if (!appRelease !== !runtimeArchive) throw new Error('PF_APP_RELEASE and PF_KIRI_RUNTIME_ARCHIVE go together.');
if (appRelease !== undefined && !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/.test(appRelease)) {
  throw new Error('PF_APP_RELEASE must be a release version such as 0.3.0-dev.31.');
}
// PF_APP_DEV=1 makes a 开发版 app (the dev channel's package): release.json `dev`, which the app keeps from its first
// start on (src/main/channel.ts readAppEdition). Required with PF_APP_RELEASE so no package is one by accident.
const appDev = process.env.PF_APP_DEV;
if (appRelease !== undefined && appDev !== '0' && appDev !== '1') throw new Error('PF_APP_DEV must be 0 or 1 with PF_APP_RELEASE.');
const kiriFiles = runtimeArchive ? [[fileURLToPath(new URL('../../workstation/kiri/start.mjs', import.meta.url)), 'start.mjs']] : [];
const runtime = runtimeArchive ? {
  version: KIRI_VERSION,
  archive: KIRI_ARCHIVE,
  sha256: '932badac44bbfa879f0260ccabff5c28314916e2b87ff7d2fab304363ba5a8c1',
} : undefined;
if (runtime && runtimeArchive) {
  const archive = resolve(runtimeArchive);
  if (!lstatSync(archive, { throwIfNoEntry: false })?.isFile() ||
      createHash('sha256').update(readFileSync(archive)).digest('hex') !== runtime.sha256) {
    throw new Error('Kiri ARM64 archive must match the pinned upstream SHA-256.');
  }
  // Keep the signed upstream bundle in its original archive. The outer
  // application signature seals the archive without re-signing Kiri itself.
  kiriFiles.push([archive, runtime.archive]);
}
for (const [source] of kiriFiles) {
  if (!lstatSync(source, { throwIfNoEntry: false })?.isFile()) throw new Error(`Missing Kiri file: ${source}`);
}

const { version, build: { productName } } = JSON.parse(readFileSync('package.json', 'utf8'));
// electron-builder names the bundle after build.productName (also the Dock name and CFBundleName).
const appName = `${productName}.app`;
const variant = runtime ? '-kiri-bundled' : '';
const stem = `polyforge-client_${version}_mac_arm64${variant}-${identity ? 'signed' : 'adhoc'}`;
const artifact = `${stem}.zip`;
const dmgArtifact = `${stem}.dmg`;
const files = [artifact, `${artifact}.blockmap`, dmgArtifact, `${dmgArtifact}.sha256`];
for (const file of files) {
  if (lstatSync(join('release', file), { throwIfNoEntry: false })) {
    throw new Error(`Refusing to overwrite release/${file}`);
  }
}

if (mode === '--preflight') {
  console.log(`Preflight OK: ${artifact}, ${dmgArtifact}`);
  process.exit(0);
}

mkdirSync('.cache', { recursive: true });
const stage = mkdtempSync(join(realpathSync('.cache'), 'mac-package-'));
const app = join(stage, 'mac-arm64', appName);
const resources = join(app, 'Contents', 'Resources');
const builderArgs = ['--arm64', '--publish', 'never', `--config.directories.output=${stage}`, `--config.mac.artifactName=${artifact}`];
if (runtime) builderArgs.push('--config.mac.minimumSystemVersion=14.0');

try {
  run('npm', ['run', 'build']);
  run('electron-builder', ['--mac', 'dir', ...builderArgs]);
  if (kiriFiles.length) {
    const kiri = join(resources, 'kiri');
    mkdirSync(kiri);
    for (const [source, name] of kiriFiles) {
      mkdirSync(dirname(join(kiri, name)), { recursive: true });
      copyFileSync(source, join(kiri, name), constants.COPYFILE_FICLONE);
    }
    if (runtime) writeFileSync(join(kiri, 'runtime.json'), JSON.stringify(runtime) + '\n', { flag: 'wx' });
    writeFileSync(join(kiri, 'release.json'), JSON.stringify({ version: appRelease, minBaseLevel: MIN_BASE_LEVEL, dev: appDev === '1' }) + '\n',
      { flag: 'wx' });
  }

  // Sign the finished bundle after electron-builder has applied all packaging changes.
  if (identity) {
    // electron-builder already pins these tools in package-lock.json.
    const { signAsync } = await import('@electron/osx-sign');
    await signAsync({
      app,
      platform: 'darwin',
      identity,
      identityValidation: false,
      preAutoEntitlements: false,
      preEmbedProvisioningProfile: false,
      // Seal data as resources. Unpacked native modules (and Electron's bundled ShipIt) are code.
      ignore: file => {
        const withinApp = file.slice(app.length);
        const isResource = withinApp.includes('/Resources/');
        const isResourceCode = /\/(?:ShipIt$|app\.asar\.unpacked\/)/.test(withinApp);
        return (isResource && !isResourceCode) || realpathSync(file) !== file;
      },
    });
    if (notaryProfile) {
      const { notarize } = await import('@electron/notarize');
      await notarize({ appPath: app, keychainProfile: notaryProfile, keychain: process.env.APPLE_KEYCHAIN || undefined });
    }
  } else if (macOS) {
    run('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', app]);
    run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);
  } else {
    run(resolve(rcodesign), ['sign', '-C', '/dev/null', '--timestamp-url', 'none', app]);
  }
  accessSync(join(app, 'Contents', '_CodeSignature', 'CodeResources'));

  const zip = join(stage, artifact);
  run('electron-builder', ['--mac', 'zip', ...builderArgs, '--prepackaged', app]);
  // The zip and the DMG carry this very bundle: what each unpacks to has the signed app's paths, modes, links and bytes.
  const appTree = treeOf(app, appName);
  const unpacked = join(stage, 'verify');
  const archivedApp = join(unpacked, appName);
  // install-mac.sh unpacks the zip with ditto.
  if (macOS) run('/usr/bin/ditto', ['-x', '-k', zip, unpacked]);
  else run('unzip', ['-q', zip, '-d', unpacked]);
  sameTree(treeOf(archivedApp, appName), appTree, artifact);
  const dmg = join(stage, dmgArtifact);
  buildDmg({ app, out: dmg, volume: productName, tools: dmgTool, work: join(stage, 'dmg-build') });
  sameTree(dmgContents({ dmg, tools: dmgTool, work: join(stage, 'dmg-check') }), [...appTree, 'Applications\tl /Applications'].sort(), dmgArtifact);
  writeFileSync(join(stage, `${dmgArtifact}.sha256`), `${fileSha256(dmg)}  ${dmgArtifact}\n`, { flag: 'wx' });
  if (identity) {
    // Verify the unpacked zip with the certificate and sealed resources.
    run('/usr/bin/codesign', ['--verify', '--deep', '--strict', archivedApp]);
    const requirement = `anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf = H"${identity}"`;
    run('/usr/bin/codesign', ['--verify', `-R=${requirement}`, archivedApp]);
    if (notaryProfile) run('/usr/bin/xcrun', ['stapler', 'validate', archivedApp]);
  }
  mkdirSync('release', { recursive: true });
  const installed = [];
  try {
    for (const file of files) {
      const destination = join('release', file);
      linkSync(join(stage, file), destination);
      installed.push(destination);
    }
  } catch (error) {
    for (const destination of installed) rmSync(destination);
    throw error;
  }
  for (const destination of installed) console.log(destination);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
