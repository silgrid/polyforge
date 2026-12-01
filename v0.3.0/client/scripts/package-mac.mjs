import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clientUpdateConfig } from '../src/main/client-update-config.mjs';
import { updateConfig } from '../src/main/kiri-update-config.mjs';

const run = (command, args) => execFileSync(command, args, { stdio: 'inherit' });
const [mode, ...extraArgs] = process.argv.slice(2);
if (extraArgs.length || (mode && mode !== '--preflight')) throw new Error('Usage: node scripts/package-mac.mjs [--preflight]');

const macOS = process.platform === 'darwin';
const rcodesign = process.env.RCODESIGN;
const feedUrl = process.env.PF_CLIENT_UPDATE_FEED_URL;
const clientUpdate = feedUrl ? clientUpdateConfig({ feedUrl }) : undefined;
const identity = process.env.PF_CLIENT_SIGN_IDENTITY?.toUpperCase();
const notaryProfile = process.env.APPLE_KEYCHAIN_PROFILE;
if ((clientUpdate || notaryProfile) && !identity) {
  throw new Error('PF_CLIENT_UPDATE_FEED_URL and APPLE_KEYCHAIN_PROFILE require PF_CLIENT_SIGN_IDENTITY.');
}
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

// The packager supplies the trusted manifest and its Docker save archive as a pair.
const seedDir = process.env.PF_KIRI_SEED_DIR;
const seed = seedDir ? [
  [fileURLToPath(new URL('../../workstation/kiri/start.mjs', import.meta.url)), 'start.mjs'],
  [resolve(seedDir, 'seed-manifest.json'), 'seed-manifest.json'],
  [resolve(seedDir, 'seed.tar'), 'seed.tar'],
] : [];
const runtimeArchive = process.env.PF_KIRI_RUNTIME_ARCHIVE;
const runtime = runtimeArchive ? {
  version: '0.3.0',
  archive: 'Kiri-0.3.0-arm64.tar.gz',
  sha256: '932badac44bbfa879f0260ccabff5c28314916e2b87ff7d2fab304363ba5a8c1',
} : undefined;
if (runtime && runtimeArchive) {
  if (!seed.length) throw new Error('PF_KIRI_RUNTIME_ARCHIVE requires PF_KIRI_SEED_DIR.');
  const archive = resolve(runtimeArchive);
  if (!lstatSync(archive, { throwIfNoEntry: false })?.isFile() ||
      createHash('sha256').update(readFileSync(archive)).digest('hex') !== runtime.sha256) {
    throw new Error('Kiri ARM64 archive must match the pinned upstream SHA-256.');
  }
  // Keep the signed upstream bundle in its original archive. The outer
  // application signature seals the archive without re-signing Kiri itself.
  seed.push([archive, runtime.archive]);
}
const updateConfigFile = process.env.PF_KIRI_UPDATE_CONFIG;
let updateConfigBytes;
if (updateConfigFile) {
  if (!seed.length) throw new Error('PF_KIRI_UPDATE_CONFIG requires PF_KIRI_SEED_DIR.');
  updateConfigBytes = readFileSync(resolve(updateConfigFile));
  if (updateConfigBytes.length > 64 * 1024) throw new Error('Kiri update configuration exceeds 64 KiB.');
  updateConfig(JSON.parse(updateConfigBytes.toString('utf8')));
  for (const name of ['update.mjs', 'switch.mjs']) seed.push([fileURLToPath(new URL(`../../workstation/kiri/${name}`, import.meta.url)), name]);
}
for (const [source] of seed) {
  if (!lstatSync(source, { throwIfNoEntry: false })?.isFile()) throw new Error(`Missing Kiri seed file: ${source}`);
}

const { version, build: { productName } } = JSON.parse(readFileSync('package.json', 'utf8'));
// electron-builder names the bundle after build.productName (also the Dock name and CFBundleName).
const appName = `${productName}.app`;
const variant = runtime ? '-kiri-bundled' : seed.length ? '-kiri' : '';
const artifact = `polyforge-client_${version}_mac_arm64${variant}-${identity ? 'signed' : 'adhoc'}.zip`;
const files = [artifact, `${artifact}.blockmap`];
for (const file of files) {
  if (lstatSync(join('release', file), { throwIfNoEntry: false })) {
    throw new Error(`Refusing to overwrite release/${file}`);
  }
}

if (mode === '--preflight') {
  console.log(`Preflight OK: ${artifact}${clientUpdate ? ' (update feed configured)' : ''}`);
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
  if (seed.length) {
    const kiri = join(resources, 'kiri');
    mkdirSync(kiri);
    for (const [source, name] of seed) copyFileSync(source, join(kiri, name), constants.COPYFILE_FICLONE);
    if (runtime) writeFileSync(join(kiri, 'runtime.json'), JSON.stringify(runtime) + '\n', { flag: 'wx' });
    if (updateConfigBytes) writeFileSync(join(kiri, 'update-config.json'), updateConfigBytes, { flag: 'wx' });
  }
  if (clientUpdate) writeFileSync(join(resources, 'client-update.json'), JSON.stringify(clientUpdate) + '\n', { flag: 'wx' });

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
      // Seal data as resources. ShipIt and unpacked native modules are code.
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
  if (identity) {
    // Verify what Squirrel will unpack, including the certificate and the sealed resources.
    const unpacked = join(stage, 'verify');
    const archivedApp = join(unpacked, appName);
    run('/usr/bin/ditto', ['-x', '-k', zip, unpacked]);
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
