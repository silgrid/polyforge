import { execFileSync } from 'node:child_process';
import { accessSync, chmodSync, constants, copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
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

// release.json names this release: the version the menu's 「检查更新…」 compares (src/main/channel.ts appRelease).
// Without PF_APP_RELEASE the package has no update check.
const appRelease = process.env.PF_APP_RELEASE;
if (appRelease !== undefined && !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/.test(appRelease)) {
  throw new Error('PF_APP_RELEASE must be a release version such as 0.3.0-rc.5.');
}

const { version, build: { productName } } = JSON.parse(readFileSync('package.json', 'utf8'));
// electron-builder names the bundle after build.productName (also the Dock name and CFBundleName).
const appName = `${productName}.app`;
const stem = `polyforge-client_${version}_mac_arm64-${identity ? 'signed' : 'adhoc'}`;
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

try {
  run('npm', ['run', 'build']);
  run('electron-builder', ['--mac', 'dir', ...builderArgs]);
  if (appRelease) writeFileSync(join(resources, 'release.json'), JSON.stringify({ version: appRelease }) + '\n', { flag: 'wx' });
  // The embedded Tailscale node (apps/desktop/tsnode): steps/mac.sh and tools/dev-build.sh build it and pass it in
  // PF_TSNODE. The app spawns it from process.resourcesPath, so a package without it is broken; it goes in before
  // the signature, which then covers it (verify-mac.py checks the nested code directory).
  const tsnode = process.env.PF_TSNODE;
  if (!tsnode) throw new Error('Set PF_TSNODE to the built tsnode binary (GOWORK=off go build -tags ts_omit_logtail; tools/release/README.md).');
  copyFileSync(tsnode, join(resources, 'tsnode'));
  chmodSync(join(resources, 'tsnode'), 0o755);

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
