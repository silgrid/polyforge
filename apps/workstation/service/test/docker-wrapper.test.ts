// carries: apps/workstation/service/container-engine-install.ts, apps/workstation/service/adapters/oci-fixup.mjs
// The docker wrapper linkCli installs (polyforge#323): a fake Kiri docker CLI that records its arguments and, for a
// save, writes a Kiri-shaped archive (manifest.json + blobs/sha256/* only) to -o or standard output.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { dockerWrapper } from '../container-engine-install.ts';

const T = { skip: process.platform !== 'linux' && 'needs Linux sh and GNU tar', timeout: 30_000 };
const fixup = fileURLToPath(new URL('../adapters/oci-fixup.mjs', import.meta.url));
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

/** The fake CLI: args (one JSON line per call) into calls.jsonl; save → the archive at SAVE_TAR to -o or stdout; FAKE_EXIT. */
const fakeDocker = (dir: string) => `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(dir, 'calls.jsonl'))}, JSON.stringify(args) + '\\n');
const code = Number(process.env.FAKE_EXIT || 0);
if (code) process.exit(code);
if (args.includes('save')) {
  const bytes = fs.readFileSync(process.env.SAVE_TAR);
  let out;
  args.forEach((a, i) => {
    if (a === '-o' || a === '--output') out = args[i + 1];
    else if (a.startsWith('--output=')) out = a.slice(9);
    else if (a.startsWith('-o=')) out = a.slice(3);
    else if (/^-o./.test(a)) out = a.slice(2);
  });
  if (out) fs.writeFileSync(out, bytes); else process.stdout.write(bytes);
} else process.stdout.write('forwarded ' + args.join(' ') + '\\n');
`;

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'pf-docker-wrapper-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'docker'), fakeDocker(root), { mode: 0o755 });
  writeFileSync(join(bin, 'docker-pf'), dockerWrapper({ docker: join(bin, 'docker'), node: process.execPath, fixup }), { mode: 0o755 });
  chmodSync(join(bin, 'docker-pf'), 0o755);
  // A node that never finishes the fixup (records its pid, creates the output it was given, sleeps): for interrupts.
  writeFileSync(join(bin, 'slow-node'), `#!/bin/sh\necho $$ > ${JSON.stringify(join(root, 'slow.pid'))}\n[ "$4" = - ] || : > "$4"\nexec sleep 30\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'docker-slow'), dockerWrapper({ docker: join(bin, 'docker'), node: join(bin, 'slow-node'), fixup }), { mode: 0o755 });
  // A Kiri-shaped save, built with GNU tar: manifest.json and two blobs.
  const src = join(root, 'src');
  mkdirSync(join(src, 'blobs', 'sha256'), { recursive: true });
  const config = JSON.stringify({ architecture: 'amd64', os: 'linux', rootfs: { type: 'layers', diff_ids: [] } });
  const layer = 'not really a layer';
  for (const blob of [config, layer]) writeFileSync(join(src, 'blobs', 'sha256', sha(blob)), blob);
  const manifest = (configBlob: string) => JSON.stringify([{ Config: `blobs/sha256/${configBlob}`, RepoTags: ['pf-b1-ocifix-test:1'],
    Layers: [`blobs/sha256/${sha(layer)}`] }]);
  writeFileSync(join(src, 'manifest.json'), manifest(sha(config)));
  const good = join(root, 'kiri.tar');
  assert.equal(spawnSync('tar', ['--format=ustar', '-C', src, '-cf', good, 'blobs', 'manifest.json']).status, 0);
  // The same with a blob whose content is not its name.
  writeFileSync(join(src, 'blobs', 'sha256', sha(config)), `${config} `);
  const forged = join(root, 'forged.tar');
  assert.equal(spawnSync('tar', ['--format=ustar', '-C', src, '-cf', forged, 'blobs', 'manifest.json']).status, 0);
  // Another engine's layout (Docker <= 24: <id>.json and <id>/layer.tar).
  const old = join(root, 'old');
  mkdirSync(join(old, 'abc'), { recursive: true });
  writeFileSync(join(old, 'abc.json'), config);
  writeFileSync(join(old, 'abc', 'layer.tar'), layer);
  writeFileSync(join(old, 'manifest.json'), JSON.stringify([{ Config: 'abc.json', RepoTags: ['x:1'], Layers: ['abc/layer.tar'] }]));
  const classic = join(root, 'classic.tar');
  assert.equal(spawnSync('tar', ['--format=ustar', '-C', old, '-cf', classic, 'abc.json', 'abc', 'manifest.json']).status, 0);
  const tmp = join(root, 'tmp');
  mkdirSync(tmp);
  const work = join(root, 'work');
  mkdirSync(work);
  const run = (args: string[], env: Record<string, string> = {}) => spawnSync(join(bin, 'docker-pf'), args, { cwd: work,
    env: { PATH: '/usr/bin:/bin', TMPDIR: tmp, SAVE_TAR: good, ...env }, maxBuffer: 16 * 1024 * 1024 });
  const calls = (): string[][] => existsSync(join(root, 'calls.jsonl'))
    ? readFileSync(join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const start = (wrapper: string, args: string[]) => spawn(join(bin, wrapper), args, { cwd: work,
    env: { PATH: '/usr/bin:/bin', TMPDIR: tmp, SAVE_TAR: good }, stdio: ['ignore', 'pipe', 'pipe'] });
  return { root, work, tmp, good, forged, classic, run, start, calls, configId: sha(config) };
}

/** The member names of a tar file or buffer, and index.json parsed. */
function oci(t: { root: string }, tar: string | Buffer) {
  const file = typeof tar === 'string' ? tar : join(t.root, 'stdout.tar');
  if (typeof tar !== 'string') writeFileSync(file, tar);
  const names = spawnSync('tar', ['-tf', file], { encoding: 'utf8' }).stdout.trim().split('\n');
  const index = names.includes('index.json') ? JSON.parse(spawnSync('tar', ['-xOf', file, 'index.json'], { encoding: 'utf8' }).stdout) : undefined;
  return { names, index };
}

test('docker save -o FILE: Kiri\'s CLI gets the command line unchanged, FILE is completed in place', T, async t => {
  const s = setup(t);
  for (const args of [['save', '-o', 'a.tar', 'pf-b1-ocifix-test:1'], ['save', '--output', 'b.tar', 'pf-b1-ocifix-test:1'],
    ['save', '--output=c.tar', 'pf-b1-ocifix-test:1'], ['save', '-od.tar', 'pf-b1-ocifix-test:1'],
    ['save', 'pf-b1-ocifix-test:1', '-o', 'e.tar', '--platform', 'linux/amd64'], ['save', '-o=f.tar', 'pf-b1-ocifix-test:1']]) {
    const before = s.calls().length;
    const r = s.run(args);
    assert.equal(r.status, 0, r.stderr.toString());
    assert.deepEqual(s.calls().slice(before), [args]);
    const file = join(s.work, args.find(a => a.endsWith('.tar'))!.replace(/^(-o=?|--output=)/, ''));
    const { names, index } = oci(s, file);
    assert.ok(names.includes('oci-layout') && names.includes('manifest.json'), names.join(' '));
    assert.equal(index.manifests.length, 1);
    assert.equal(index.manifests[0].annotations['io.containerd.image.name'], 'docker.io/library/pf-b1-ocifix-test:1');
  }
  assert.deepEqual(readdirSync(s.work).sort(), ['a.tar', 'b.tar', 'c.tar', 'd.tar', 'e.tar', 'f.tar']);
});

test('docker save to standard output: saved to a temporary file, completed, then written out; the temporary file goes', T, async t => {
  const s = setup(t);
  const r = s.run(['save', 'pf-b1-ocifix-test:1']);
  assert.equal(r.status, 0, r.stderr.toString());
  assert.equal(r.stderr.toString(), '');
  const [call] = s.calls();
  assert.deepEqual(call!.slice(0, 3), ['save', 'pf-b1-ocifix-test:1', '-o']);
  assert.ok(call![3]!.startsWith(`${s.tmp}/`));
  assert.equal(oci(s, r.stdout).index.manifests.length, 1);
  assert.deepEqual(readdirSync(s.tmp), []);
});

test('docker image save and global options before the command are read; the CLI sees them unchanged', T, async t => {
  const s = setup(t);
  for (const args of [['image', 'save', '-o', 'i.tar', 'x'], ['--context', 'default', '-H', 'unix:///var/run/docker.sock', '--debug', 'save', '-o', 'g.tar', 'x'],
    ['--host=unix:///s', '-cdefault', '--tlsverify', '--log-level', 'warn', '--config', '/cfg', 'image', 'save', '-o', 'h.tar', 'x']]) {
    const before = s.calls().length;
    const r = s.run(args);
    assert.equal(r.status, 0, r.stderr.toString());
    assert.deepEqual(s.calls().slice(before), [args]);
    assert.ok(oci(s, join(s.work, args[args.length - 2]!)).index, args.join(' '));
  }
  const r = s.run(['-D', 'image', 'save', 'x']);
  assert.equal(r.status, 0);
  assert.ok(oci(s, r.stdout).index);
});

test('every other command line goes to Kiri\'s CLI unchanged, exit code included', T, async t => {
  const s = setup(t);
  for (const args of [['version'], ['ps', '-a'], ['exec', 'c', 'redis-cli', 'save'], ['run', '--rm', 'img', 'save'], ['image', 'ls'],
    ['save', '--unknown', 'x'], ['save'], ['save', '-o', 'a', '-o', 'b', 'x'], ['save', '-o'], ['--', 'save', 'x'], ['image', '--help', 'save'],
    ['save', '-o', '-', 'x'], ['save', '-o', '-x.tar', 'y'], ['-v', 'save', 'x']]) {
    const before = s.calls().length;
    const r = s.run(args);
    assert.deepEqual(s.calls().slice(before), [args], args.join(' '));
    if (!args.includes('save')) assert.equal(r.stdout.toString(), `forwarded ${args.join(' ')}\n`);
    else if (!args.some(a => a.startsWith('-o'))) assert.ok(r.stdout.equals(readFileSync(s.good)), `${args.join(' ')}: Kiri's bytes as they are`);
  }
  // An unknown save option: Kiri's own archive, not completed.
  assert.equal(oci(s, s.run(['save', '--unknown', 'x']).stdout).index, undefined);
  for (const code of [1, 3, 125]) {
    assert.equal(s.run(['ps'], { FAKE_EXIT: String(code) }).status, code);
    // A failed save: its exit code, no fixup, no file.
    assert.equal(s.run(['save', '-o', 'f.tar', 'x'], { FAKE_EXIT: String(code) }).status, code);
    assert.equal(s.run(['save', 'x'], { FAKE_EXIT: String(code) }).status, code);
  }
  assert.equal(existsSync(join(s.work, 'f.tar')), false);
  assert.deepEqual(readdirSync(s.tmp), []);
});

test('a fixup that fails: non-zero exit, a clear message, no file left behind', T, async t => {
  const s = setup(t);
  const r = s.run(['save', '-o', 'bad.tar', 'x'], { SAVE_TAR: s.forged });
  assert.equal(r.status, 1);
  assert.match(r.stderr.toString(), /does not match its name/);
  assert.match(r.stderr.toString(), /没能把 bad\.tar 补齐为 OCI 镜像布局/);
  assert.deepEqual(readdirSync(s.work), []);
  const out = s.run(['save', 'x'], { SAVE_TAR: s.forged });
  assert.equal(out.status, 1);
  assert.equal(out.stdout.length, 0, 'nothing on standard output: no half archive');
  assert.match(out.stderr.toString(), /没能把存档补齐为 OCI 镜像布局.*标准输出上没有写任何内容/);
  assert.deepEqual(readdirSync(s.tmp), []);
});

test('another engine\'s layout: Kiri\'s CLI output as it is, one line 未补齐 OCI 布局 on stderr, the CLI\'s exit code', T, async t => {
  const s = setup(t);
  const bytes = readFileSync(s.classic);
  const file = s.run(['save', '-o', 'old.tar', 'x'], { SAVE_TAR: s.classic });
  assert.equal(file.status, 0, file.stderr.toString());
  assert.ok(readFileSync(join(s.work, 'old.tar')).equals(bytes));
  assert.match(file.stderr.toString(), /^docker save：未补齐 OCI 布局：.+\n$/);
  assert.equal(file.stderr.toString().split('\n').length, 2, 'one line');
  const out = s.run(['save', 'x'], { SAVE_TAR: s.classic });
  assert.equal(out.status, 0, out.stderr.toString());
  assert.ok(out.stdout.equals(bytes));
  assert.match(out.stderr.toString(), /^docker save：未补齐 OCI 布局：.+\n$/);
  assert.deepEqual(readdirSync(s.work), ['old.tar']);
  assert.deepEqual(readdirSync(s.tmp), []);
});

test('interrupted during the fixup (SIGTERM, SIGINT): the fixup is stopped, no temporary file is left, exit 143 / 130', T, async t => {
  const s = setup(t);
  for (const [signal, code, args] of [['SIGTERM', 143, ['save', '-o', 'i.tar', 'x']], ['SIGINT', 130, ['save', '-o', 'j.tar', 'x']],
    ['SIGTERM', 143, ['save', 'x']]] as const) {
    rmSync(join(s.root, 'slow.pid'), { force: true });
    const child = s.start('docker-slow', [...args]);
    const exited = new Promise<number | null>(done => child.on('exit', c => done(c)));
    for (let i = 0; i < 200 && !existsSync(join(s.root, 'slow.pid')); i++) await delay(25);
    const pid = Number(readFileSync(join(s.root, 'slow.pid'), 'utf8'));
    await delay(100);
    const started = Date.now();
    child.kill(signal);
    assert.equal(await exited, code, `${signal} ${args.join(' ')}`);
    assert.ok(Date.now() - started < 5_000, 'stopped at once, not after the fixup');
    await delay(100);
    assert.throws(() => process.kill(pid, 0), 'the fixup process is gone');
    assert.deepEqual(readdirSync(s.work).filter(name => name.includes('.pf-oci-')), [], args.join(' '));
    assert.deepEqual(readdirSync(s.tmp), []);
  }
});

test('an archive that already has index.json (Docker >= 25) comes out unchanged', T, async t => {
  const s = setup(t);
  assert.equal(s.run(['save', '-o', 'once.tar', 'x']).status, 0);
  const once = readFileSync(join(s.work, 'once.tar'));
  const r = s.run(['save', '-o', 'twice.tar', 'x'], { SAVE_TAR: join(s.work, 'once.tar') });
  assert.equal(r.status, 0, r.stderr.toString());
  assert.ok(readFileSync(join(s.work, 'twice.tar')).equals(once));
});
