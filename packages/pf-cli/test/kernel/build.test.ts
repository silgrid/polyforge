// build.test.ts — bin/pf as scripts/build.mjs makes it (CONTRACT D1/D2):
// one ESM file with the image's node shebang that `node --check` accepts;
// node:http never loaded by a run (A1 H2); the version stamped like Go's
// -ldflags -X (TestW136VersionJSONCommitField); a lane's verb module
// bundled and loaded only when its verb runs; `pf aihub …` handed to
// <bundle>/station/aihub/aihub by execve — same pid, argv after `aihub`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkg = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const dir = mkdtempSync(join(tmpdir(), 'c0-build-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const env = { PATH: process.env.PATH!, HOME: join(dir, 'home'), XDG_CONFIG_HOME: join(dir, 'xdg') };

function build(pkgDir: string, outfile: string, ...extra: string[]): void {
  const r = spawnSync(process.execPath, [join(pkgDir, 'scripts', 'build.mjs'), '--outfile', outfile, ...extra], { cwd: pkgDir, encoding: 'utf8', env: { PATH: process.env.PATH! } });
  assert.equal(r.status, 0, r.stderr);
}
function pf(bin: string, args: string[], extraEnv: Record<string, string> = {}) {
  return spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', env: { ...env, ...extraEnv } });
}

test('build: one ESM file, the env node shebang, node --check clean, no node:http on a run', { timeout: 60_000 }, () => {
  const bin = join(dir, 'b1', 'bin', 'pf');
  build(pkg, bin);
  const text = readFileSync(bin, 'utf8');
  assert.ok(text.startsWith('#!/usr/bin/env node\n'), text.slice(0, 60));
  // the bundled npm yaml's license notice (ISC: in all copies), its LICENSE verbatim
  const yamlDir = dirname(createRequire(import.meta.url).resolve('yaml/package.json'));
  const yamlVersion = (JSON.parse(readFileSync(join(yamlDir, 'package.json'), 'utf8')) as { version: string }).version;
  assert.ok(text.startsWith(`#!/usr/bin/env node\n/*! Third-party code in this file: yaml@${yamlVersion} (ISC)\n\n${readFileSync(join(yamlDir, 'LICENSE'), 'utf8').trimEnd()}\n*/\n`), text.slice(0, 200));
  assert.equal(spawnSync(process.execPath, ['--check', bin]).status, 0);
  assert.doesNotMatch(text, /from\s*"node:https?"/);
  const probe = `process.argv=[process.argv[0], ${JSON.stringify(bin)}, '--json', 'version']; await import(${JSON.stringify('file://' + bin)}); process.on('exit', () => process.stderr.write('\\n' + JSON.stringify(process.moduleLoadList)))`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  const loaded = JSON.parse(r.stderr.trim().split('\n').pop()!) as string[];
  assert.deepEqual(loaded.filter((m) => /^NativeModule (_?https?|_http_\w+)$/.test(m)), []);
  assert.match(r.stdout, /^\{"version":"dev","capabilities":\[/);
});

test('build: the version and commit are stamped (TestW136VersionJSONCommitField)', { timeout: 60_000 }, () => {
  const dev = join(dir, 'b2', 'pf');
  build(pkg, dev, '--version', 'v0.2.4-dev.3', '--commit', '05819e2cafe');
  for (const argv of [['--json', 'version'], ['--json', '--version']]) {
    const doc = JSON.parse(pf(dev, argv).stdout) as { version: string; commit?: string; capabilities: string[] };
    assert.equal(doc.version, 'v0.2.4-dev.3');
    assert.equal(doc.commit, '05819e2cafe');
    assert.ok(doc.capabilities.length > 0);
  }
  assert.equal(pf(dev, ['version']).stdout, 'v0.2.4-dev.3\n');
  assert.equal(pf(dev, ['-version']).stdout, 'v0.2.4-dev.3\n');
  const rel = join(dir, 'b3', 'pf');
  build(pkg, rel, '--version', 'v0.2.4');
  for (const argv of [['--json', 'version'], ['--json', '--version']]) {
    assert.equal(pf(rel, argv).stdout, '{"version":"v0.2.4","capabilities":["cells-v1","config-host-cell-v1"],"contract":{"min":1,"max":2}}\n');
  }
  // NoConfigLoad: version answers under a malformed --config
  writeFileSync(join(dir, 'broken.toml'), 'not valid toml at all');
  assert.equal(pf(rel, ['--config', join(dir, 'broken.toml'), 'version']).status, 0);
});

test('build: a lane’s verb module is bundled and initialized only when its verb runs', { timeout: 60_000 }, () => {
  const copy = join(dir, 'pkg');
  cpSync(join(pkg, 'src'), join(copy, 'src'), { recursive: true });
  // the copy carries no landed lane's verbs: only the fake queue module below, whatever has landed
  rmSync(join(copy, 'src', 'verbs'), { recursive: true, force: true });
  cpSync(join(pkg, 'scripts'), join(copy, 'scripts'), { recursive: true });
  cpSync(join(pkg, 'package.json'), join(copy, 'package.json'));
  symlinkSync(join(pkg, '..', '..', 'node_modules'), join(dir, 'node_modules'));
  symlinkSync(join(pkg, '..', 'contract'), join(dir, 'contract'));
  symlinkSync(join(pkg, '..', 'host'), join(dir, 'host'));
  symlinkSync(join(pkg, '..', 'kernel'), join(dir, 'kernel'));
  symlinkSync(join(pkg, '..', 'memory'), join(dir, 'memory'));
  symlinkSync(join(pkg, '..', 'settings'), join(dir, 'settings'));
  symlinkSync(join(pkg, '..', 'workspace'), join(dir, 'workspace'));
  mkdirSync(join(copy, 'src', 'verbs', 'queue'), { recursive: true });
  writeFileSync(
    join(copy, 'src', 'verbs', 'queue', 'index.ts'),
    `import type { Verb } from '../../kernel/index.ts';
process.stderr.write('queue module initialized\\n');
const cancel: Verb = { usage: 'pf cancel <id>', setup() {}, async run(cli, _fs, pos) { cli.stdout.write('fake cancel ' + pos.join(' ') + '\\n'); } };
export const verbs: Record<string, Verb> = { cancel };
`,
  );
  const bin = join(dir, 'b4', 'pf');
  build(copy, bin);
  const c = pf(bin, ['cancel', 'wi_1']);
  assert.deepEqual([c.status, c.stdout, c.stderr], [0, 'fake cancel wi_1\n', 'queue module initialized\n']);
  const v = pf(bin, ['version']);
  assert.deepEqual([v.status, v.stderr], [0, '']);
  // the module has no `queue` verb itself, and file's module is absent
  assert.deepEqual([pf(bin, ['queue']).status, pf(bin, ['queue']).stderr], [2, 'queue module initialized\npf: queue: not in this build of the TS pf yet\n']);
  assert.deepEqual([pf(bin, ['file', 'show', 'x']).status, pf(bin, ['file', 'show', 'x']).stderr], [2, 'pf: file: not in this build of the TS pf yet\n']);
});

test('build: `pf aihub …` is the built-in AIHub binary by execve — same pid, argv after aihub, env unchanged', { timeout: 60_000 }, () => {
  const bundle = join(dir, 'bundle');
  const bin = join(bundle, 'bin', 'pf');
  build(pkg, bin);
  const aihub = join(bundle, 'station', 'aihub', 'aihub');
  mkdirSync(dirname(aihub), { recursive: true });
  writeFileSync(aihub, '#!/bin/sh\necho "pid=$$"\necho "argv0=$0"\nfor a in "$@"; do echo "arg=$a"; done\necho "env=$PF_PROBE"\nexit 7\n');
  chmodSync(aihub, 0o755);
  // through a symlink to bin/pf, as a PATH entry would be: the bundle is found from the real path
  const link = join(dir, 'pf-link');
  symlinkSync(bin, link);
  const r = spawnSync(process.execPath, [link, 'aihub', 'migrate', '--data-dir', '/x y', '--check'], { encoding: 'utf8', env: { ...env, PF_PROBE: 'kept' } });
  assert.equal(r.status, 7, r.stderr);
  assert.equal(r.stdout, `pid=${r.pid}\nargv0=${aihub}\narg=migrate\narg=--data-dir\narg=/x y\narg=--check\nenv=kept\n`);
  // no AIHub binary: the failure is named, exit 1
  rmSync(aihub);
  const m = pf(bin, ['aihub']);
  assert.equal(m.status, 1);
  assert.equal(m.stderr, `pf: aihub: ${aihub}: no such file or directory\n`);
});
