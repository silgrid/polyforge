import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createPackage, extractFile, listPackage } from '@electron/asar';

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
  copyFileSync(new URL('scripts/package-linux.mjs', client), join(cwd, 'scripts/package-linux.mjs'));
  const icon = readFileSync(new URL('assets/linux/256x256.png', client));
  writeFileSync(join(cwd, 'assets/linux/256x256.png'), icon);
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
  execFileSync('tar', ['-xzf', join(cwd, 'release', artifact), '-C', local]);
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
  for (const file of ['polyforge-client', 'chrome-sandbox', 'chrome_crashpad_handler']) {
    assert.equal(statSync(join(app, file)).mode & 0o7777, 0o755);
  }
  assert.equal(readFileSync(join(app, 'LICENSE.electron.txt'), 'utf8'), 'runtime license');
  assert.deepEqual(readFileSync(join(app, 'polyforge-client.png')), icon);
  const desktop = join(app, 'polyforge-client.desktop');
  assert.equal(statSync(desktop).mode & 0o777, 0o644);
  const entry = readFileSync(desktop, 'utf8');
  assert.match(entry, /^\[Desktop Entry\]\nType=Application\nName=Polyforge\n/m);
  assert.ok(entry.includes(String.raw`Exec=sh -c "exec \\"\\$HOME/.local/lib/polyforge-client/${version}/polyforge-client\\""` + '\n'));
  assert.match(entry, /^Icon=polyforge-client$/m);
  assert.match(entry, /^StartupWMClass=polyforge-client$/m);
});
