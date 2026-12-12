#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, constants, copyFileSync, createReadStream, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync,
  mkdtempSync, openSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parseHostVersion, parseReleasePayloadVersion } from '../../../packages/shared/src/versions.ts';
import { buildStation } from './build-station.mjs';
import { linuxUnits, nativeFilename, nativeTree, PTY_ENTRY, verifyNativeTar } from './native-layout.mjs';
import { AIHUB_ENTRY, bundleInputs, stationEntries } from './package.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const usage = 'Usage: node native-package.mjs --unsigned --version V --min-client V [--os linux|darwin] --arch amd64|arm64\n'
  + '  --pf-artifact DIR --aihub-sha256 HEX --runtime DIR --web DIR --hostop FILE --out DIR [--official-history FILE] [--prune-dev]';

async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest('hex');
}

function sync(path) {
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function occupied(path) {
  try { lstatSync(path); return true; } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }
}

function publish(out, stage, name, pruneDev, os) {
  const tar = join(stage, name), sidecar = `${tar}.sha256`;
  const dest = join(out, name);
  sync(tar);
  sync(sidecar);
  // Serialize only final publication and pruning; the open directory descriptor releases the lock on exit.
  const fd = openSync(out, 'r');
  try {
    execFileSync('/usr/bin/flock', ['--exclusive', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] });
    if (occupied(dest)) throw new Error(`Native archive already exists: ${dest}`);
    // A sidecar without its tar can only be an interrupted publication. The tar name is the commit marker.
    renameSync(sidecar, `${dest}.sha256`);
    fsyncSync(fd);
    linkSync(tar, dest);
    fsyncSync(fd);
    if (pruneDev) {
      const published = readdirSync(out, { withFileTypes: true }).flatMap(entry => {
        if (!entry.isFile()) return [];
        const match = /^polyforge-host-(.+)-(linux|darwin)-(amd64|arm64)\.tar$/.exec(entry.name);
        const time = match?.[2] === os && parseHostVersion(match[1])?.local;
        return time && existsSync(join(out, `${entry.name}.sha256`)) ? [{ name: entry.name, time }] : [];
      });
      published.sort((a, b) => a.time === b.time ? (a.name < b.name ? 1 : -1) : (a.time < b.time ? 1 : -1));
      for (const { name: old } of published.slice(3)) {
        rmSync(join(out, old));
        rmSync(join(out, `${old}.sha256`), { force: true });
      }
      fsyncSync(fd);
    }
  } finally { closeSync(fd); }
}

async function main() {
  const mandatory = ['version', 'min-client', 'arch', 'pf-artifact', 'aihub-sha256', 'runtime', 'web', 'hostop', 'out'];
  const { values: o } = parseArgs({ options: {
    ...Object.fromEntries([...mandatory, 'official-history'].map(key => [key, { type: 'string' }])),
    os: { type: 'string', default: 'linux' }, unsigned: { type: 'boolean' }, 'prune-dev': { type: 'boolean' },
  } });
  if (!o.unsigned || mandatory.some(key => !o[key])) throw new Error(usage);
  const { arch, os, version } = o;
  const name = nativeFilename(version, arch, os);
  const minClient = o['min-client'];
  if (!parseReleasePayloadVersion(minClient)) throw new Error('Expected --min-client as a Polyforge release version');
  if (!/^[a-f0-9]{64}$/.test(o['aihub-sha256'])) throw new Error('Expected a pinned lowercase SHA-256 for aihub');
  if (o['prune-dev'] && !parseHostVersion(version).local) throw new Error(usage);
  const built = mkdtempSync(join(tmpdir(), 'pf-native-build-'));
  try {
    const hostop = resolve(o.hostop);
    const hostopInfo = lstatSync(hostop);
    if (!hostopInfo.isFile() || !hostopInfo.size) throw new Error('Expected a nonempty bundled hostop.mjs');
    execFileSync(process.execPath, ['--check', hostop], { stdio: ['ignore', 'ignore', 'pipe'] });
    const { artifact, web, runtime, stamp, entries } = await bundleInputs(o, built);
    if (os === 'linux') {
      entries.push(...Object.entries(linuxUnits).map(([file, mode]) => [join(here, file), file, mode]));
    } else {
      const pty = join(artifact, 'pf-pty');
      if (!lstatSync(pty, { throwIfNoEntry: false })?.isFile()) throw new Error('Expected --pf-artifact/pf-pty for Darwin');
      entries.push([pty, PTY_ENTRY, 0o755]);
    }
    if (stamp.version !== version || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(stamp.commit)) {
      throw new Error('The pf artifact must report the exact native package version and a Git commit');
    }
    mkdirSync(resolve(o.out), { recursive: true });
    const out = realpathSync(o.out);
    if ([artifact, web, runtime].some(input => {
      const rel = relative(input, out);
      return rel === '' || (rel !== '..' && !rel.startsWith('../'));
    })) throw new Error('The output directory must be outside the bundle inputs');
    if (occupied(join(out, name))) throw new Error(`Native archive already exists: ${join(out, name)}`);
    await buildStation({ out: built, ...stamp });
    const release = join(built, '.release.json');
    writeFileSync(release, JSON.stringify({ version, platform: `${os}/${arch}`, commit: stamp.commit, minClient }) + '\n');
    entries.push(...await stationEntries(built), [release, '.release.json', 0o644], [hostop, 'hostop/hostop.mjs', 0o644]);
    const tree = join(built, 'tree');
    const files = new Map();
    let expanded = 0;
    for (const [source, name, mode] of entries) {
      const dest = join(tree, name);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(source, dest, constants.COPYFILE_EXCL);
      chmodSync(dest, mode);
      const sha256 = await hashFile(dest);
      if (name === AIHUB_ENTRY && sha256 !== o['aihub-sha256']) throw new Error('aihub SHA-256 does not match the pinned digest');
      const size = lstatSync(dest).size;
      expanded += size;
      files.set(name, { size, mode, sha256 });
    }
    writeFileSync(join(tree, 'manifest.json'), JSON.stringify({ algorithm: 'pf-tree-v1', files: files.size, expanded, tree: nativeTree(files) }) + '\n');
    chmodSync(join(tree, 'manifest.json'), 0o644);
    const stage = mkdtempSync(join(out, '.host-package-'));
    try {
      const tar = join(stage, name);
      const env = { ...process.env, LC_ALL: 'C' };
      delete env.TAR_OPTIONS;
      execFileSync('tar', ['--create', '--format=ustar', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner',
        '--file', tar, '--directory', tree, '--no-recursion', '--null', '--files-from=-'], {
        env, input: [...files.keys(), 'manifest.json'].sort().join('\0') + '\0', stdio: ['pipe', 'ignore', 'pipe'],
      });
      const sha256 = await hashFile(tar);
      verifyNativeTar(tar, sha256);
      writeFileSync(`${tar}.sha256`, `${sha256}  ${name}\n`);
      chmodSync(tar, 0o644);
      chmodSync(`${tar}.sha256`, 0o644);
      publish(out, stage, name, o['prune-dev'], os);
      console.log(join(out, name));
    } finally { rmSync(stage, { recursive: true, force: true }); }
  } finally { rmSync(built, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(); }
  catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
