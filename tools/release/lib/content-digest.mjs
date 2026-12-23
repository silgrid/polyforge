#!/usr/bin/env node
// Content digests of the dev release artifacts: a series' build output reduced to its portable content, so a new
// version with unchanged content has the same digest. Only paths, types, whether a file's owner executable bit is set
// (files 0755 or 0644, directories 0755), symlink targets and file bytes count; container metadata (tar order/mtime/owner/pax, DMG/HFS+ timestamps, gzip header) and the version stamps
// (release.json, pf.mjs/station.mjs version and commit literals, Mach-O code signature tail, CodeResources) do not.
// mac-app reuses client-package-check.mjs's extractDmg/walk so there is one DMG extraction. android digests the source
// snapshot (from android_snapshot) plus the signing certificate, never the APK's manifest or dex (which embed version).
// aihub digests both architectures' unstamped cmd/aihub builds (-buildvcs=false, from the checkout source, with the
// Go toolchain pinned by source/go.mod), deploy/Dockerfile and the deploy package's file list without released-versions,
// so version stamps stay out.
// CLI: node content-digest.mjs native-host TAR | linux-client TAR.GZ | mac-app DMG [--dmg-tools DIR] |
//                              android APK SNAPSHOT | aihub FILE [--source DIR]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { extractDmg, walk } from './client-package-check.mjs';

const message = error => error instanceof Error ? error.message : String(error);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const byteOrder = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const modeOf = st => (st.isDirectory() || (st.mode & 0o100)) ? '0755' : '0644';

/** Canonical JSON: object keys sorted at every level, no whitespace. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function replaceBytes(data, needle, replacement) {
  if (!needle.length) return data;
  const parts = [];
  let pos = 0, at;
  while ((at = data.indexOf(needle, pos)) !== -1) {
    parts.push(data.subarray(pos, at), Buffer.from(replacement));
    pos = at + needle.length;
  }
  parts.push(data.subarray(pos));
  return Buffer.concat(parts);
}

function releaseJsonDigest(data, drop) {
  let value;
  try { value = JSON.parse(data.toString('utf8')); }
  catch (error) { throw new Error(`release.json is not JSON: ${message(error)}`); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('release.json is not a JSON object');
  for (const key of drop) delete value[key];
  return Buffer.from(canonicalJson(value));
}

function extractArchive(file, work) {
  const tree = join(work, 'tree');
  mkdirSync(tree);
  try {
    execFileSync('tar', ['-xpf', file, '-C', tree, '--no-same-owner'], { stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (error) {
    throw new Error(`unreadable archive ${basename(file)}: ${message(error)}`);
  }
  return tree;
}

function entryFor(root, path, transform) {
  const full = join(root, path), st = lstatSync(full);
  if (st.isSymbolicLink()) return { path, type: 'l', target: readlinkSync(full) };
  if (st.isDirectory()) return { path, type: 'd', mode: modeOf(st) };
  if (!st.isFile()) throw new Error(`unsupported file type: ${path}`);
  let data = readFileSync(full);
  if (transform) data = transform(path, data);
  return { path, type: 'f', mode: modeOf(st), sha256: sha256(data) };
}

function treeEntries(root, transform, skip = () => false) {
  const out = [];
  for (const path of walk(root, root, [], true).sort(byteOrder)) {
    if (skip(path)) continue;
    out.push(entryFor(root, path, transform));
  }
  return out;
}

function digestOf(series, entries, extra = {}) {
  return sha256(Buffer.from(canonicalJson({ schema: 1, series, ...extra, entries })));
}

function hostRelease(data) {
  let meta;
  try { meta = JSON.parse(data.toString('utf8')); }
  catch (error) { throw new Error(`.release.json is not JSON: ${message(error)}`); }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new Error('.release.json is not a JSON object');
  if (typeof meta.version !== 'string' || typeof meta.commit !== 'string') {
    throw new Error('.release.json must carry string version and commit');
  }
  return meta;
}

/** Content digest of a native host tar: .release.json without version/commit, pf.mjs/station.mjs version/commit literals normalized. */
export function hostTarDigest(tar) {
  const work = mkdtempSync(join(tmpdir(), 'pf-digest-host-'));
  try {
    const root = extractArchive(tar, work);
    const releasePath = join(root, '.release.json');
    if (!existsSync(releasePath)) throw new Error('native host tar has no .release.json');
    const meta = hostRelease(readFileSync(releasePath));
    const version = Buffer.from(meta.version), commit = Buffer.from(meta.commit);
    const entries = treeEntries(root, (path, data) => {
      if (path === '.release.json') return releaseJsonDigest(data, ['version', 'commit']);
      if (path === 'bin/pf.mjs' || path === 'station/station.mjs') {
        return replaceBytes(replaceBytes(data, version, '<VERSION>'), commit, '<COMMIT>');
      }
      return data;
    });
    return digestOf('native-host', entries);
  } finally { rmSync(work, { recursive: true, force: true }); }
}

/** Content digest of a Linux client tar.gz: the resources/release.json version is dropped. */
export function linuxClientDigest(file) {
  const work = mkdtempSync(join(tmpdir(), 'pf-digest-linux-'));
  try {
    const root = extractArchive(file, work);
    const entries = treeEntries(root, (path, data) => {
      if (path.endsWith('/resources/release.json')) return releaseJsonDigest(data, ['version']);
      return data;
    });
    return digestOf('linux-client', entries);
  } finally { rmSync(work, { recursive: true, force: true }); }
}

const THIN = new Set(['cefaedfe', 'feedface', 'cffaedfe', 'feedfacf']);
const FAT = new Set(['cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca']);
const LC_CODE_SIGNATURE = 0x1d;

function thinMachoPrefix(data) {
  const hex = data.subarray(0, 4).toString('hex');
  if (!THIN.has(hex)) return data;
  const little = hex === 'cefaedfe' || hex === 'cffaedfe';
  const is64 = hex === 'cffaedfe' || hex === 'feedfacf';
  const u32 = at => little ? data.readUInt32LE(at) : data.readUInt32BE(at);
  if (data.length < (is64 ? 32 : 28)) return data;
  const ncmds = u32(16);
  let at = is64 ? 32 : 28;
  for (let i = 0; i < ncmds; i++) {
    if (at + 8 > data.length) return data;
    const cmd = u32(at), size = u32(at + 4);
    if (size < 8 || at + size > data.length) return data;
    if (cmd === LC_CODE_SIGNATURE && size >= 16) {
      const dataoff = u32(at + 8);
      if (dataoff <= data.length) return data.subarray(0, dataoff);
    }
    at += size;
  }
  return data;
}

/** Mach-O bytes up to LC_CODE_SIGNATURE's dataoff (thin or fat slices); other files are returned unchanged. */
export function machoCodePrefix(data) {
  const hex = data.length >= 4 ? data.subarray(0, 4).toString('hex') : '';
  if (THIN.has(hex)) return thinMachoPrefix(data);
  if (!FAT.has(hex)) return data;
  const little = hex === 'bebafeca' || hex === 'bfbafeca';
  const is64 = hex === 'cafebabf' || hex === 'bfbafeca';
  const u32 = at => little ? data.readUInt32LE(at) : data.readUInt32BE(at);
  if (data.length < 8) return data;
  const count = u32(4);
  if (count > 64) return data;
  const archSize = is64 ? 32 : 20;
  if (8 + count * archSize > data.length) return data;
  const parts = [Buffer.from('FAT'), u32Canonical(count)];
  for (let i = 0; i < count; i++) {
    const at = 8 + i * archSize;
    const cputype = u32(at), cpusubtype = u32(at + 4);
    const offset = is64 ? Number(little ? data.readBigUInt64LE(at + 8) : data.readBigUInt64BE(at + 8)) : u32(at + 8);
    const size = is64 ? Number(little ? data.readBigUInt64LE(at + 16) : data.readBigUInt64BE(at + 16)) : u32(at + 12);
    const align = u32(is64 ? at + 24 : at + 16);
    if (offset + size > data.length) return data;
    const prefix = thinMachoPrefix(data.subarray(offset, offset + size));
    parts.push(u32Canonical(cputype), u32Canonical(cpusubtype), u32Canonical(align),
      u32Canonical(prefix.length), prefix);
  }
  return Buffer.concat(parts);
}

function u32Canonical(value) {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value >>> 0);
  return out;
}

/** Content digest of a Mac app DMG: app tree without HFS+ times, CodeResources, release.json version and signature tails. */
export function macAppDigest(dmg, { dmgTools = '' } = {}) {
  const work = mkdtempSync(join(tmpdir(), 'pf-digest-mac-'));
  try {
    const { root, cleanup } = extractDmg(dmg, dmgTools, work);
    try {
      const app = join(root, 'Polyforge Dev.app');
      if (!existsSync(app)) throw new Error('DMG has no Polyforge Dev.app');
      const entries = treeEntries(app, (path, data) => {
        if (path === 'Contents/Resources/release.json') return releaseJsonDigest(data, ['version']);
        return machoCodePrefix(data);
      }, path => path === 'Contents/_CodeSignature/CodeResources');
      return digestOf('mac-app', entries);
    } finally { cleanup(); }
  } finally { rmSync(work, { recursive: true, force: true }); }
}

function buildTool(name) {
  if (process.env.ANDROID_BUILD_TOOLS) return join(process.env.ANDROID_BUILD_TOOLS, name);
  const base = join(process.env.HOME ?? homedir(), 'Android', 'Sdk', 'build-tools');
  if (existsSync(base)) {
    const dirs = readdirSync(base).filter(entry => statSync(join(base, entry)).isDirectory())
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    if (dirs.length) return join(base, dirs.at(-1), name);
  }
  return name;
}

function androidCertSha256(apk) {
  let out;
  try { out = execFileSync(buildTool('apksigner'), ['verify', '--print-certs', apk], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch (error) { throw new Error(`apksigner failed on ${basename(apk)}: ${message(error)}`); }
  const match = /^Signer #1 certificate SHA-256 digest: ([0-9a-f]{64})$/m.exec(out);
  if (!match) throw new Error('apksigner printed no signing certificate');
  return match[1];
}

function androidSnapshotRoot(source, work) {
  if (lstatSync(source).isDirectory()) return source;
  const tree = join(work, 'tree');
  mkdirSync(tree);
  try { execFileSync('tar', ['-xzf', source, '-C', tree, '--no-same-owner'], { stdio: ['ignore', 'ignore', 'pipe'] }); }
  catch (error) { throw new Error(`unreadable source snapshot ${basename(source)}: ${message(error)}`); }
  const names = readdirSync(tree);
  return names.length === 1 && statSync(join(tree, names[0])).isDirectory() ? join(tree, names[0]) : tree;
}

/** Content digest of an Android APK's source snapshot (file contents and executable bits only, AAR included) plus its signing certificate. */
export function androidDigest(apk, source) {
  const work = mkdtempSync(join(tmpdir(), 'pf-digest-android-'));
  try {
    const certSha256 = androidCertSha256(apk);
    const entries = treeEntries(androidSnapshotRoot(source, work));
    return digestOf('android', entries, { certSha256 });
  } finally { rmSync(work, { recursive: true, force: true }); }
}

function defaultAihubSource() {
  return join(dirname(fileURLToPath(import.meta.url)), '../../..');
}

function aihubDeployPackage(file) {
  if (existsSync(file) && statSync(file).isDirectory()) {
    const matches = readdirSync(file).filter(name => /^polyforge-aihub-deploy-.*\.tar\.gz$/.test(name));
    if (matches.length !== 1) throw new Error(`aihub: directory must hold one deploy package (${file})`);
    return join(file, matches[0]);
  }
  const name = basename(file);
  if (/^polyforge-aihub-deploy-.*\.tar\.gz$/.test(name)) return file;
  const match = /^polyforge-aihub-(.+)-(?:arm64|amd64)(?:\.tar\.zst|\.json)$/.exec(name);
  if (!match) throw new Error(`aihub: cannot find the deploy package for ${name}`);
  const deploy = join(dirname(file), `polyforge-aihub-deploy-${match[1]}.tar.gz`);
  if (!existsSync(deploy)) throw new Error(`aihub: deploy package missing: ${basename(deploy)}`);
  return deploy;
}

function aihubToolchain(source) {
  const file = join(source, 'go.mod');
  let text;
  try { text = readFileSync(file, 'utf8'); }
  catch (error) { throw new Error(`aihub: cannot read go.mod: ${message(error)}`); }
  let go = '', toolchain = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\/\/.*$/, '').trim();
    if (!go) { const match = /^go\s+(\S+)$/.exec(line); if (match) go = match[1]; }
    if (!toolchain) { const match = /^toolchain\s+(\S+)$/.exec(line); if (match) toolchain = match[1]; }
  }
  if (toolchain) {
    if (!/^go\d+\.\d+\.\d+$/.test(toolchain)) throw new Error(`aihub: go.mod toolchain must pin a full Go version: ${toolchain}`);
    return toolchain;
  }
  if (go) {
    if (!/^\d+\.\d+\.\d+$/.test(go)) throw new Error(`aihub: go.mod go directive has no full Go version: go ${go}`);
    return `go${go}`;
  }
  throw new Error('aihub: go.mod pins no Go toolchain');
}

/** Content digest of the AIHub series: unstamped cmd/aihub builds per arch, deploy/Dockerfile, deploy package minus released-versions. */
export function aihubDigest(file, { source = defaultAihubSource(), go = 'go' } = {}) {
  const work = mkdtempSync(join(tmpdir(), 'pf-digest-aihub-'));
  try {
    const toolchain = aihubToolchain(source);
    const deploy = aihubDeployPackage(file);
    const binaries = [];
    for (const arch of ['arm64', 'amd64']) {
      const out = join(work, `aihub-${arch}`);
      try {
        execFileSync(go, ['build', '-trimpath', '-buildvcs=false', '-o', out, './cmd/aihub'], {
          cwd: source,
          env: { ...process.env, GOWORK: 'off', CGO_ENABLED: '0', GOOS: 'linux', GOARCH: arch, GOTOOLCHAIN: toolchain },
          stdio: ['ignore', 'ignore', 'pipe'],
        });
      } catch (error) { throw new Error(`cannot build unstamped cmd/aihub for linux/${arch}: ${message(error)}`); }
      binaries.push({ arch, sha256: sha256(readFileSync(out)) });
    }
    binaries.sort((a, b) => byteOrder(a.arch, b.arch));
    const root = extractArchive(deploy, work);
    const entries = treeEntries(root, undefined, path => path === 'released-versions');
    return digestOf('aihub', entries, { binaries, dockerfile: entryFor(source, 'deploy/Dockerfile') });
  } finally { rmSync(work, { recursive: true, force: true }); }
}

function main(args) {
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: {
      'dmg-tools': { type: 'string', default: process.env.PF_DMG_TOOLS ?? '' },
      source: { type: 'string', default: '' },
    } });
  } catch (error) {
    console.error(`content-digest: ${message(error)}`);
    return 2;
  }
  const [series, file, source] = parsed.positionals;
  const argc = parsed.positionals.length;
  const badArity = series === 'android' ? argc !== 3 : series === 'aihub' ? argc < 2 || argc > 3 : argc !== 2;
  if (!file || badArity) {
    console.error('usage: content-digest.mjs native-host TAR | linux-client TAR.GZ | mac-app DMG [--dmg-tools DIR] | android APK SNAPSHOT | aihub FILE [--source DIR]');
    return 2;
  }
  try {
    let digest;
    if (series === 'native-host') digest = hostTarDigest(file);
    else if (series === 'linux-client') digest = linuxClientDigest(file);
    else if (series === 'mac-app') digest = macAppDigest(file, { dmgTools: parsed.values['dmg-tools'] });
    else if (series === 'android') digest = androidDigest(file, source);
    else if (series === 'aihub') digest = aihubDigest(file, { source: parsed.values.source || source || defaultAihubSource() });
    else {
      console.error(`content-digest: unknown series ${series}`);
      return 2;
    }
    process.stdout.write(`${digest}\n`);
    return 0;
  } catch (error) {
    console.error(`content-digest: ${message(error)}`);
    return 1;
  }
}

if (process.argv[1] && basename(process.argv[1]) === 'content-digest.mjs') {
  process.exitCode = main(process.argv.slice(2));
}
