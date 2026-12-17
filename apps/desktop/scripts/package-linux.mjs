import { execFileSync } from 'node:child_process';
import { constants, accessSync, chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { identityArgs, identityFor, isDevClient, validateAppRelease } from './client-identity.mjs';

if (process.platform !== 'linux' || process.arch !== 'x64') {
  throw new Error('Linux client packaging requires Linux amd64.');
}
process.chdir(fileURLToPath(new URL('../', import.meta.url)));
const require = createRequire(import.meta.url);
const { name, version, desktopName, build, devDependencies } = JSON.parse(readFileSync('package.json', 'utf8'));
const dev = isDevClient(process.env);
const appRelease = validateAppRelease(process.env.PF_APP_RELEASE, dev);
const { productName } = identityFor(dev, build);
const identity = identityArgs(dev);
// A dev install sits beside the rc one under the same app root: its own version directory and desktop entry.
const appDir = dev ? `${version}-dev` : version;
const desktopFile = dev ? desktopName.replace(/\.desktop$/, '-dev.desktop') : desktopName;
const wmClass = dev ? productName : desktopName.replace(/\.desktop$/, '');
const dist = join(dirname(require.resolve('electron/package.json')), 'dist');
if (readFileSync(join(dist, 'version'), 'utf8').trim() !== devDependencies.electron) {
  throw new Error(`Install the pinned Electron ${devDependencies.electron} distribution before packaging.`);
}
accessSync(join(dist, 'electron'), constants.X_OK);

const run = (command, args) => execFileSync(command, args, { stdio: 'inherit' });
const out = resolve(build.directories.output);
const filename = `${name}_${version}_amd64.tar.gz`;
mkdirSync(out, { recursive: true });
const stage = mkdtempSync(join(out, '.linux-package-'));
try {
  run('npm', ['run', 'build']);
  run('electron-builder', ['--linux', 'dir', '--x64', '--publish', 'never',
    `--config.directories.output=${stage}`, `--config.electronDist=${dist}`, '--config.npmRebuild=false', ...identity]);
  const app = join(stage, appDir);
  renameSync(join(stage, 'linux-unpacked'), app);
  rmSync(join(app, 'resources/default_app.asar'), { force: true });
  copyFileSync('assets/linux/256x256.png', join(app, `${name}.png`));
  const profile = join(app, `${name}.apparmor`);
  copyFileSync('assets/linux/polyforge-client.apparmor', profile);
  chmodSync(profile, 0o644);
  copyFileSync('assets/linux/launch.sh', join(app, 'launch.sh'));
  chmodSync(join(app, 'launch.sh'), 0o755);
  if (appRelease) writeFileSync(join(app, 'resources/release.json'), JSON.stringify({ version: appRelease }) + '\n', { flag: 'wx' });
  // The desktop file and Exec parser both unescape backslashes before passing the command to sh.
  writeFileSync(join(app, desktopFile), `[Desktop Entry]
Type=Application
Name=${productName}
${String.raw`Exec=sh -c "exec \\"\\$HOME/.local/lib/${name}/${appDir}/launch.sh\\""`}
Icon=${name}
StartupWMClass=${wmClass}
Terminal=false
Categories=Development;
`, { mode: 0o644 });
  run('tar', ['-czf', join(stage, filename), '-C', stage, appDir]);
  renameSync(join(stage, filename), join(out, filename));
  console.log(join(out, filename));
} finally {
  rmSync(stage, { recursive: true, force: true });
}
