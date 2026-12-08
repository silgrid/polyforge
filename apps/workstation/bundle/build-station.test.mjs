// carries: apps/workstation/bundle/build-station.mjs, apps/workstation/service/hub-key.ts, packages/pf-cli/scripts/third-party.mjs
// The station as one esbuild bundle (A1 H1, CONTRACT 附录 D): the files a module finds beside itself keep their places,
// import.meta.main stays an entry's, the version is bin/pf's, and anything the bundle could not serve fails the build.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildStation, STATION_ENTRIES } from './build-station.mjs';

async function tree(t, files) {
  const root = await mkdtemp(join(tmpdir(), 'pf-station-build-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    await mkdir(join(root, name, '..'), { recursive: true });
    await writeFile(join(root, name), text);
  }
  return root;
}

test('a service module\'s import.meta.url names its station/ place, import.meta.main is an entry\'s only, the stamp is bin/pf\'s', { timeout: 60_000 }, async t => {
  const root = await tree(t, {
    'svc/main.ts': "import { asset } from './sub/mod.ts';\nimport { nested } from './lib.mjs';\n"
      + 'declare const __PF_VERSION__: string;\ndeclare const __PF_COMMIT__: string;\n'
      + 'console.log(JSON.stringify({ asset, nested, main: import.meta.main, version: __PF_VERSION__, commit: __PF_COMMIT__ }));\n',
    'svc/sub/mod.ts': "export const asset: string = new URL('../assets/worker.py', import.meta.url).href;\n",
    'svc/lib.mjs': 'export const nested = import.meta.main;\n',
  });
  const out = join(root, 'out');
  const sizes = await buildStation({ out, version: 'v0.3.0-dev.29', commit: 'abc123', root: join(root, 'svc'), entries: { 'main.mjs': 'main.ts' } });
  assert.deepEqual(Object.keys(sizes), ['main.mjs']);
  const answer = JSON.parse(execFileSync(process.execPath, [join(out, 'main.mjs')], { encoding: 'utf8' }));
  assert.deepEqual(answer, { asset: pathToFileURL(join(out, 'assets/worker.py')).href, nested: false, main: true, version: 'v0.3.0-dev.29', commit: 'abc123' });
});

// The station's /status reports the version of pf-cli's kernel/version.ts (pf-station engine/status.ts imports it): the
// build stamps that module, a workspace package, with bin/pf's own version and commit, as bin/pf's build stamps it.
test('the stamp reaches pf-cli\'s kernel version module, the one the station\'s /status reads', { timeout: 60_000 }, async t => {
  const kernel = fileURLToPath(new URL('../../../packages/pf-cli/src/kernel/version.ts', import.meta.url));
  const status = readFileSync(fileURLToPath(new URL('../../../packages/pf-station/src/engine/status.ts', import.meta.url)), 'utf8');
  // status.ts takes `version` (and other names) from that module: whatever else it imports, the stamped binding is read
  assert.match(status, /^import \{[^}]*\bversion\b[^}]*\} from '@polyforge\/pf-cli\/kernel';$/m);
  const root = await tree(t, { 'svc/main.ts': `import { versionJSON } from ${JSON.stringify(kernel)};\nconsole.log(versionJSON());\n` });
  const out = join(root, 'out');
  await buildStation({ out, version: 'v0.3.0-dev.29', commit: 'abc123', root: join(root, 'svc'), entries: { 'main.mjs': 'main.ts' } });
  const { version, commit } = JSON.parse(execFileSync(process.execPath, [join(out, 'main.mjs')], { encoding: 'utf8' }));
  assert.deepEqual({ version, commit }, { version: 'v0.3.0-dev.29', commit: 'abc123' });
});

for (const [name, files, expected] of [
  ['import.meta.url outside service/ (its file is not in a Bundle)', {
    'svc/main.ts': "import { at } from '../pkg/at.mjs';\nconsole.log(at);\n", 'pkg/at.mjs': 'export const at = import.meta.url;\n',
  }, /import\.meta\.url in .*pkg\/at\.mjs: the station bundle keeps only service\/'s/],
  ['import.meta.dirname', { 'svc/main.ts': 'console.log(import.meta.dirname);\n' }, /import\.meta\.dirname in .*main\.ts/],
  ['a computed dynamic import', { 'svc/main.ts': "const name = process.argv[2] ?? './x.mjs';\nawait import(name);\n" }, /a dynamic import of a computed specifier, which the station bundle cannot serve/],
  ['a missing module', { 'svc/main.ts': "import './gone.ts';\n" }, /Could not resolve "\.\/gone\.ts"/],
]) {
  test(`the build refuses ${name}`, { timeout: 60_000 }, async t => {
    const root = await tree(t, files);
    await assert.rejects(buildStation({ out: join(root, 'out'), root: join(root, 'svc'), entries: { 'main.mjs': 'main.ts' } }), expected);
  });
}

test('the real station builds: station.mjs and hub-key.mjs load under node with nothing but node: modules', { timeout: 120_000 }, async t => {
  const out = await mkdtemp(join(tmpdir(), 'pf-station-build-real-'));
  t.after(() => rm(out, { recursive: true, force: true }));
  const sizes = await buildStation({ out, version: 'v0.3.0-dev.29', commit: 'abc123', feedbackEndpoint: 'https://feedback.example.test' });
  assert.deepEqual(Object.keys(sizes).sort(), Object.keys(STATION_ENTRIES).sort());
  execFileSync(process.execPath, ['--check', join(out, 'station.mjs')]);
  // the page's pf feedback carries the same default intake as bin/pf
  assert.ok(readFileSync(join(out, 'station.mjs'), 'utf8').includes('"https://feedback.example.test"'), 'station.mjs carries the build\'s feedback intake');
  // the bundled npm yaml's license notice (ISC: in all copies) opens each file, its LICENSE verbatim
  const yamlDir = dirname(createRequire(import.meta.url).resolve('yaml/package.json'));
  const { version } = JSON.parse(readFileSync(join(yamlDir, 'package.json'), 'utf8'));
  const head = `/*! Third-party code in this file: yaml@${version} (ISC)\n\n${readFileSync(join(yamlDir, 'LICENSE'), 'utf8').trimEnd()}\n*/\n`;
  for (const file of Object.keys(STATION_ENTRIES)) assert.ok(readFileSync(join(out, file), 'utf8').startsWith(head), `${file} opens with npm yaml's license notice`);
  // The launcher's imports (hub.mjs bindHubKey, and dev.31's probeHubKey): the module loads alone and exports the two
  // functions.
  const exported = execFileSync(process.execPath, ['--input-type=module', '-e',
    `const m = await import(${JSON.stringify(pathToFileURL(join(out, 'hub-key.mjs')).href)}); process.stdout.write(Object.keys(m).join(',') + ':' + typeof m.bindHubKey + ',' + typeof m.probeHubKey);`],
  { encoding: 'utf8', cwd: out });
  assert.equal(exported, 'bindHubKey,probeHubKey:function,function');
});

// A Bundle is rebuilt and compared byte for byte (the release's bundle-check), so the station's bytes must not depend on
// where the build runs or where the checkout lives: esbuild's module comments name each source relative to the
// repository root, never to the working directory (they named the release run directory before).
test('the real station is the same bytes from any working directory and names no build path', { timeout: 180_000 }, async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'pf-station-build-cwd-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const repo = fileURLToPath(new URL('../../..', import.meta.url)).replace(/\/$/, '');
  const builds = [];
  for (const name of ['one', 'two/deeper']) {
    const cwd = join(tmp, name);
    await mkdir(cwd, { recursive: true });
    execFileSync(process.execPath, [fileURLToPath(new URL('./build-station.mjs', import.meta.url)), '--out', join(cwd, 'out'),
      '--version', 'v0.3.0-dev.30', '--commit', 'abc123'], { cwd, env: { PATH: process.env.PATH, HOME: tmp }, stdio: 'ignore' });
    builds.push(Object.fromEntries(Object.keys(STATION_ENTRIES).map(file => [file, readFileSync(join(cwd, 'out', file))])));
  }
  for (const file of Object.keys(STATION_ENTRIES)) {
    assert.ok(builds[0][file].equals(builds[1][file]), `${file} differs between two working directories`);
    const text = builds[0][file].toString('utf8');
    for (const path of [tmp, repo]) assert.ok(!text.includes(path), `${file} names ${path}`);
    const outside = text.split('\n').filter(line => /^\/\/ (?:\.\.\/|\/)/.test(line));
    assert.deepEqual(outside.slice(0, 3), [], `${file} names sources outside the repository root`);
  }
});
