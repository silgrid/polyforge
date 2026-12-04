import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, copyFileSync, createReadStream, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KIRI_ARCHIVE, KIRI_VERSION } from '../src/main/kiri-pin.mjs';
import { readBase } from '../../workstation/kiri/start.mjs';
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

// The packager supplies the host image as export-base.mjs wrote it (base.json, the trusted manifest, and base.tar.zst,
// the seedless image: base + stage 0 only, boot/CONTRACT.md 附录 B; the first start downloads the channel's Bundle, so
// the app ships no Bundle and its first launch needs the network) and the Kiri runtime with them: an image without the
// runtime would list 本机 on every Mac and only ever say that the package has no runtime.
const baseDir = process.env.PF_KIRI_BASE_DIR;
const runtimeArchive = process.env.PF_KIRI_RUNTIME_ARCHIVE;
if (!baseDir !== !runtimeArchive) throw new Error('PF_KIRI_BASE_DIR and PF_KIRI_RUNTIME_ARCHIVE go together.');
const kiriFiles = baseDir ? [
  [fileURLToPath(new URL('../../workstation/kiri/start.mjs', import.meta.url)), 'start.mjs'],
  [resolve(baseDir, 'base.json'), 'base/base.json'],
  [resolve(baseDir, 'base.tar.zst'), 'base/base.tar.zst'],
] : [];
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
if (baseDir) {
  // The pair start.mjs checks on the user's Mac, checked here first: a mismatch would only fail the first start there.
  const base = await readBase(resolve(baseDir, 'base.json'));
  // Only a seedless image (stage 0 version 2 or later, its label copied into base.json by export-base.mjs).
  if (!(base.stage0 >= 2)) throw new Error('base.json must name a seedless host image (stage0 2 or later): rebuild the image and export it again.');
  const archive = resolve(baseDir, 'base.tar.zst');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  if (lstatSync(archive).size !== base.size || hash.digest('hex') !== base.sha256) {
    throw new Error('base.tar.zst must match the size and SHA-256 in base.json.');
  }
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
