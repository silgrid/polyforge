#!/usr/bin/env node
// Content digests of the dev release artifacts: a series' build output reduced to its portable content, so a new
// version with unchanged content has the same digest. Only paths, types, permission bits, symlink targets and file
// bytes count; container metadata (tar order/mtime/owner/pax, DMG/HFS+ timestamps, gzip header) and the version stamps
// (release.json, pf.mjs/station.mjs version and commit literals, Mach-O code signature tail, CodeResources) do not.
// mac-app reuses client-package-check.mjs's extractDmg/walk so there is one DMG extraction. android digests the source
// snapshot (from android_snapshot) plus the signing certificate, never the APK's manifest or dex (which embed version).
// CLI: node content-digest.mjs native-host TAR | linux-client TAR.GZ | mac-app DMG [--dmg-tools DIR] |
//                              android APK SNAPSHOT
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import { extractDmg, walk } from './client-package-check.mjs';

const message = error => error instanceof Error ? error.message : String(error);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const byteOrder = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const modeOf = st => (st.mode & 0o777).toString(8).padStart(4, '0');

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

/** Content digest of an Android APK's source snapshot (every file and mode, AAR included) plus its signing certificate. */
export function androidDigest(apk, source) {
  const work = mkdtempSync(join(tmpdir(), 'pf-digest-android-'));
  try {
    const certSha256 = androidCertSha256(apk);
    const entries = treeEntries(androidSnapshotRoot(source, work));
    return digestOf('android', entries, { certSha256 });
  } finally { rmSync(work, { recursive: true, force: true }); }
}

function main(args) {
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: { 'dmg-tools': { type: 'string', default: process.env.PF_DMG_TOOLS ?? '' } } });
  } catch (error) {
    console.error(`content-digest: ${message(error)}`);
    return 2;
  }
  const [series, file, source] = parsed.positionals;
  const arity = series === 'android' ? 3 : 2;
  if (!file || parsed.positionals.length !== arity) {
    console.error('usage: content-digest.mjs native-host TAR | linux-client TAR.GZ | mac-app DMG [--dmg-tools DIR] | android APK SNAPSHOT');
    return 2;
  }
  try {
    let digest;
    if (series === 'native-host') digest = hostTarDigest(file);
    else if (series === 'linux-client') digest = linuxClientDigest(file);
    else if (series === 'mac-app') digest = macAppDigest(file, { dmgTools: parsed.values['dmg-tools'] });
    else if (series === 'android') digest = androidDigest(file, source);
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
