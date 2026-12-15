import { execFileSync } from 'node:child_process';
import { constants, accessSync, chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'linux' || process.arch !== 'x64') {
  throw new Error('Linux client packaging requires Linux amd64.');
}
process.chdir(fileURLToPath(new URL('../', import.meta.url)));
const require = createRequire(import.meta.url);
const { name, version, desktopName, build, devDependencies } = JSON.parse(readFileSync('package.json', 'utf8'));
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
    `--config.directories.output=${stage}`, `--config.electronDist=${dist}`, '--config.npmRebuild=false']);
  const app = join(stage, version);
  renameSync(join(stage, 'linux-unpacked'), app);
  rmSync(join(app, 'resources/default_app.asar'), { force: true });
  // The embedded Tailscale node (apps/desktop/tsnode): steps/linux-client.sh and tools/dev-build.sh build it and pass
  // it in PF_TSNODE. The app spawns it from process.resourcesPath, so a package without it is broken.
  const tsnode = process.env.PF_TSNODE;
  if (!tsnode) throw new Error('Set PF_TSNODE to the built tsnode binary (GOWORK=off go build -tags ts_omit_logtail; tools/release/README.md).');
  copyFileSync(tsnode, join(app, 'resources', 'tsnode'));
  chmodSync(join(app, 'resources', 'tsnode'), 0o755);
  copyFileSync('assets/linux/256x256.png', join(app, `${name}.png`));
  const profile = join(app, `${name}.apparmor`);
  copyFileSync('assets/linux/polyforge-client.apparmor', profile);
  chmodSync(profile, 0o644);
  copyFileSync('assets/linux/launch.sh', join(app, 'launch.sh'));
  chmodSync(join(app, 'launch.sh'), 0o755);
  // The desktop file and Exec parser both unescape backslashes before passing the command to sh.
  writeFileSync(join(app, desktopName), `[Desktop Entry]
Type=Application
Name=${build.productName}
${String.raw`Exec=sh -c "exec \\"\\$HOME/.local/lib/${name}/${version}/launch.sh\\""`}
Icon=${name}
StartupWMClass=${desktopName.replace(/\.desktop$/, '')}
Terminal=false
Categories=Development;
`, { mode: 0o644 });
  run('tar', ['-czf', join(stage, filename), '-C', stage, version]);
  renameSync(join(stage, filename), join(out, filename));
  console.log(join(out, filename));
} finally {
  rmSync(stage, { recursive: true, force: true });
}
