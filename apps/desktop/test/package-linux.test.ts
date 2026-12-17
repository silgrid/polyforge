import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createPackage, extractFile, listPackage } from '@electron/asar';
import { LINUX_SANDBOX_PROFILE, LINUX_SANDBOX_SYSCTL, linuxSandboxCommand } from '../src/shared/linux-sandbox.ts';

const client = new URL('../', import.meta.url);
const bins = fileURLToPath(new URL('../../node_modules/.bin/', client));

test('Linux packaging builds a versioned user-local archive with the app, runtime and desktop entry', {
  skip: process.platform !== 'linux' || process.arch !== 'x64',
}, async t => {
  const pkg = JSON.parse(readFileSync(new URL('package.json', client), 'utf8'));
  assert.deepEqual(pkg.build.linux.target, ['dir']);
  const cwd = mkdtempSync(join(tmpdir(), 'client-package-'));
  t.after(() => { rmSync(cwd, { recursive: true, force: true }); });
  const version = '0.3.0-rc.5';
  const electron = pkg.devDependencies.electron;
  const dist = 'node_modules/electron/dist';
  for (const dir of ['assets/linux', 'scripts', 'default-app', join(dist, 'resources')]) mkdirSync(join(cwd, dir), { recursive: true });
  for (const file of ['package-linux.mjs', 'client-identity.mjs']) copyFileSync(new URL(`scripts/${file}`, client), join(cwd, 'scripts', file));
  const icon = readFileSync(new URL('assets/linux/256x256.png', client));
  writeFileSync(join(cwd, 'assets/linux/256x256.png'), icon);
  for (const file of ['polyforge-client.apparmor', 'launch.sh']) copyFileSync(new URL(`assets/linux/${file}`, client), join(cwd, 'assets/linux', file));
  // A git archive can supply group-writable assets even when the checkout does not.
  chmodSync(join(cwd, 'assets/linux/polyforge-client.apparmor'), 0o664);
  writeFileSync(join(cwd, 'node_modules/electron/package.json'), JSON.stringify({ name: 'electron', version: electron }));
  writeFileSync(join(cwd, dist, 'version'), `${electron}\n`);
  for (const file of ['electron', 'chrome-sandbox', 'chrome_crashpad_handler']) {
    writeFileSync(join(cwd, dist, file), file, { mode: 0o755 });
  }
  writeFileSync(join(cwd, dist, 'LICENSE'), 'runtime license');
  writeFileSync(join(cwd, 'default-app/index.js'), '');
  await createPackage(join(cwd, 'default-app'), join(cwd, dist, 'resources/default_app.asar'));
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ ...pkg, version, devDependencies: { electron }, scripts: {
    ...pkg.scripts, build: 'node fixture-build.cjs',
  } }));
  writeFileSync(join(cwd, 'fixture-build.cjs'), `
    const fs = require('node:fs');
    for (const file of ['main/index.js', 'preload/index.js', 'renderer/index.html', 'web/index.html']) {
      fs.mkdirSync('out/' + file.split('/')[0], { recursive: true });
      fs.writeFileSync('out/' + file, file);
    }
  `);

  const result = spawnSync('npm', ['run', 'package:linux'], { cwd, encoding: 'utf8', env: {
    ...process.env, PATH: bins + delimiter + process.env.PATH,
  } });
  assert.equal(result.status, 0, result.error?.message ?? `${result.stdout}\n${result.stderr}`);
  const artifact = `polyforge-client_${version}_amd64.tar.gz`;
  assert.deepEqual(readdirSync(join(cwd, 'release')), [artifact]);
  const local = join(cwd, 'local app');
  mkdirSync(local);
  // The extracting user's umask must not hide incorrect archive permissions.
  execFileSync('tar', ['-xzpf', join(cwd, 'release', artifact), '-C', local]);
  assert.deepEqual(readdirSync(local), [version]);
  const app = join(local, version);
  const asar = join(app, 'resources/app.asar');
  const packaged = JSON.parse(extractFile(asar, 'package.json').toString());
  assert.deepEqual([packaged.name, packaged.version, packaged.desktopName], ['polyforge-client', version, 'polyforge-client.desktop']);
  assert.ok(!existsSync(join(app, 'resources/default_app.asar')));
  for (const file of ['main/index.js', 'preload/index.js', 'renderer/index.html']) {
    assert.equal(extractFile(asar, `out/${file}`).toString(), file);
  }
  assert.ok(!listPackage(asar, { isPack: false }).some(file => file.startsWith('/out/web')));
  assert.equal(readFileSync(join(app, 'polyforge-client'), 'utf8'), 'electron');
  for (const file of ['polyforge-client', 'launch.sh', 'chrome-sandbox', 'chrome_crashpad_handler']) {
    assert.equal(statSync(join(app, file)).mode & 0o7777, 0o755);
  }
  assert.equal(readFileSync(join(app, 'LICENSE.electron.txt'), 'utf8'), 'runtime license');
  assert.deepEqual(readFileSync(join(app, 'polyforge-client.png')), icon);
  assert.equal(statSync(join(app, 'polyforge-client.apparmor')).mode & 0o777, 0o644);
  assert.match(readFileSync(join(app, 'polyforge-client.apparmor'), 'utf8'),
    /^profile polyforge-client @\{HOME\}\/\.local\/lib\/polyforge-client\/\*\/polyforge-client flags=\(unconfined\) \{\n {2}userns,$/m);
  const desktop = join(app, 'polyforge-client.desktop');
  assert.equal(statSync(desktop).mode & 0o777, 0o644);
  const entry = readFileSync(desktop, 'utf8');
  assert.match(entry, /^\[Desktop Entry\]\nType=Application\nName=Polyforge\n/m);
  assert.ok(entry.includes(String.raw`Exec=sh -c "exec \\"\\$HOME/.local/lib/polyforge-client/${version}/launch.sh\\""` + '\n'));
  assert.match(entry, /^Icon=polyforge-client$/m);
  assert.match(entry, /^StartupWMClass=polyforge-client$/m);

  // The local dev client: its own productName in the packaged package.json (Electron's app name and userData) and
  // desktop entry, with the same Linux layout.
  assert.equal(existsSync(join(app, 'resources/release.json')), false);
  rmSync(join(cwd, 'release'), { recursive: true, force: true });
  const devResult = spawnSync('npm', ['run', 'package:linux'], { cwd, encoding: 'utf8', env: {
    ...process.env, PATH: bins + delimiter + process.env.PATH, PF_CLIENT_DEV: '1',
    PF_APP_RELEASE: '0.3.0-dev.20261217.1',
  } });
  assert.equal(devResult.status, 0, devResult.error?.message ?? `${devResult.stdout}\n${devResult.stderr}`);
  execFileSync('tar', ['-xzpf', join(cwd, 'release', artifact), '-C', local]);
  assert.deepEqual(readdirSync(local).sort(), [`${version}-dev`, version].sort());
  const devApp = join(local, `${version}-dev`);
  assert.equal(JSON.parse(extractFile(join(devApp, 'resources/app.asar'), 'package.json').toString()).productName, 'Polyforge Dev');
  assert.deepEqual(JSON.parse(readFileSync(join(devApp, 'resources/release.json'), 'utf8')), { version: '0.3.0-dev.20261217.1' });
  assert.equal(existsSync(join(devApp, 'polyforge-client.desktop')), false);
  const devEntry = readFileSync(join(devApp, 'polyforge-client-dev.desktop'), 'utf8');
  assert.match(devEntry, /^Name=Polyforge Dev$/m);
  assert.match(devEntry, /^StartupWMClass=Polyforge Dev$/m);
  assert.ok(devEntry.includes(String.raw`Exec=sh -c "exec \\"\\$HOME/.local/lib/polyforge-client/${version}-dev/launch.sh\\""` + '\n'));
});

test('the launcher stops with the AppArmor install command where user namespaces are restricted and the profile is missing', {
  skip: process.platform !== 'linux',
}, t => {
  const dir = mkdtempSync(join(tmpdir(), 'client-launch-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const app = join(dir, 'local app');
  const bin = join(dir, 'bin');
  mkdirSync(app);
  mkdirSync(bin);
  const sysctl = join(dir, 'restrict'), profile = join(dir, 'profile');
  // The launcher's two system paths, pointed at files this test controls.
  writeFileSync(join(app, 'launch.sh'), readFileSync(new URL('assets/linux/launch.sh', client), 'utf8')
    .replace(LINUX_SANDBOX_SYSCTL, sysctl).replaceAll(LINUX_SANDBOX_PROFILE, profile), { mode: 0o755 });
  writeFileSync(join(app, 'polyforge-client'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${join(dir, 'started')}"\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'notify-send'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${join(dir, 'notified')}"\n`, { mode: 0o755 });
  const launch = () => {
    rmSync(join(dir, 'started'), { force: true });
    rmSync(join(dir, 'notified'), { force: true });
    return spawnSync(join(app, 'launch.sh'), ['--flag', 'two words'], { encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin` } });
  };
  const started = () => existsSync(join(dir, 'started')) ? readFileSync(join(dir, 'started'), 'utf8') : undefined;

  writeFileSync(sysctl, '1\n');
  const refused = launch();
  assert.equal(refused.status, 1);
  assert.equal(started(), undefined);
  // The health check's row offers the same command.
  const command = linuxSandboxCommand(join(app, 'polyforge-client.apparmor')).replaceAll(LINUX_SANDBOX_PROFILE, profile);
  assert.ok(refused.stderr.includes(command), refused.stderr);
  assert.ok(readFileSync(join(dir, 'notified'), 'utf8').includes(command));

  writeFileSync(profile, '');
  assert.equal(launch().status, 0);
  assert.equal(started(), '--flag\ntwo words\n');
  rmSync(profile);
  writeFileSync(sysctl, '0\n');
  assert.equal(launch().status, 0);
  assert.equal(started(), '--flag\ntwo words\n');
  rmSync(sysctl);
  assert.equal(launch().status, 0);
  assert.equal(started(), '--flag\ntwo words\n');
});
