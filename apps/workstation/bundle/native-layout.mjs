import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { parseHostVersion, parseReleasePayloadVersion } from '../../../packages/shared/src/versions.ts';

export const machines = new Map([['amd64', 62], ['arm64', 183]]);
export const PTY_ENTRY = 'bin/pf-pty';
const executableEntries = ['runtime/bin/node', 'station/aihub/aihub', PTY_ENTRY];
export const linuxUnits = Object.freeze({
  'units/polyforge-aihub.service.in': 0o644, 'units/polyforge-station.service.in': 0o644,
  'units/sudoers.in': 0o644, 'units/pf.in': 0o644,
});
const commonFiles = Object.freeze({
  'bin/pf': 0o755, 'bin/pf.mjs': 0o644, 'runtime/bin/node': 0o755, 'runtime/LICENSE': 0o644,
  'station/station.mjs': 0o644, 'station/hub-key.mjs': 0o644, 'station/aihub/aihub': 0o755, 'station/package.json': 0o644,
  'station/skills/polyforge/SKILL.md': 0o644, 'station/skills/output-format/SKILL.md': 0o644,
  'hostop/hostop.mjs': 0o644, 'web/index.html': 0o644, 'workflows/_official.json': 0o644,
  '.release.json': 0o644, 'manifest.json': 0o644,
});
const limit = 512 * 1024 * 1024;
const metadataLimit = 8192;
const block = 512;
const zero = Buffer.alloc(block);
const hex = /^[a-f0-9]{64}$/;
const namePart = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

function supportedTarget(os, arch) {
  return os === 'linux' ? machines.has(arch) : os === 'darwin' && arch === 'arm64';
}

export function nativeFilename(version, arch, os = 'linux') {
  if (!parseHostVersion(version) || !supportedTarget(os, arch)) throw new Error('Invalid native host version or architecture for target OS');
  return `polyforge-host-${version}-${os}-${arch}.tar`;
}

export function nativeTree(files) {
  const hash = createHash('sha256');
  for (const path of [...files.keys()].sort()) {
    const { sha256, mode, size } = files.get(path);
    hash.update(`${sha256} ${mode === 0o755 ? 'x' : '-'} ${size} ${path}\n`);
  }
  return hash.digest('hex');
}

export function nativeElf(bytes, arch, name) {
  if (bytes.length < 64 || !bytes.subarray(0, 7).equals(Buffer.from([0x7f, 69, 76, 70, 2, 1, 1])) ||
      ![0, 3].includes(bytes[7]) || ![2, 3].includes(bytes.readUInt16LE(16)) ||
      bytes.readUInt16LE(18) !== machines.get(arch) || bytes.readUInt32LE(20) !== 1) {
    throw new Error(`${name}: expected a 64-bit Linux ELF executable for ${arch}`);
  }
}

function nativeMachO(bytes, name) {
  if (bytes.length < 32 || bytes.readUInt32LE(0) !== 0xfeedfacf ||
      bytes.readUInt32LE(4) !== 0x0100000c || bytes.readUInt32LE(12) !== 2) {
    throw new Error(`${name}: expected a 64-bit Darwin arm64 Mach-O executable`);
  }
}

function field(header, offset, length) {
  const bytes = header.subarray(offset, offset + length);
  const end = bytes.indexOf(0);
  if (bytes.some(byte => byte > 127) || (end !== -1 && bytes.subarray(end).some(byte => byte !== 0))) {
    throw new Error('Invalid USTAR header field');
  }
  return bytes.subarray(0, end === -1 ? length : end).toString('ascii');
}

function octal(header, offset, length) {
  const value = header.toString('latin1', offset, offset + length);
  if (!/^ *[0-7]+[\0 ]*$/.test(value)) throw new Error('Invalid USTAR numeric field');
  return Number.parseInt(value, 8);
}

function checkPath(path, requiredFiles) {
  if (Object.hasOwn(requiredFiles, path)) return;
  if (!/^(?:web\/assets|workflows|station\/(?:adapters|pi-extensions|skills\/(?:polyforge|output-format)))\//.test(path) ||
      path.split('/').some(part => !namePart.test(part))) throw new Error(`Invalid native tar path: ${path}`);
}

/** Verify a private staged archive before publishing or extracting it. The expected digest comes from the caller's trusted source. */
export function verifyNativeTar(path, expectedSha256) {
  if (!hex.test(expectedSha256)) throw new Error('Expected a lowercase archive SHA-256');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit || stat.size % block !== 0) throw new Error('Invalid native tar size');
    const archive = createHash('sha256');
    const buffer = Buffer.alloc(1024 * 1024);
    let offset = 0;
    function read(n) {
      if (offset + n > stat.size) throw new Error('Truncated native tar');
      let filled = 0;
      while (filled < n) {
        const count = readSync(fd, buffer, filled, n - filled, offset + filled);
        if (!count) throw new Error('Truncated native tar');
        filled += count;
      }
      offset += n;
      const bytes = buffer.subarray(0, n);
      archive.update(bytes);
      return bytes;
    }
    const files = new Map();
    const heads = new Map();
    let release, manifest;
    while (true) {
      const header = read(block);
      if (header.equals(zero)) break;
      if (header.toString('ascii', 257, 265) !== 'ustar\0' + '00') throw new Error('Expected USTAR header');
      const checksum = header.reduce((sum, byte, i) => sum + (i >= 148 && i < 156 ? 32 : byte), 0);
      if (octal(header, 148, 8) !== checksum) throw new Error('Invalid USTAR header checksum');
      if (header[156] !== 48 || field(header, 157, 100)) throw new Error('Expected regular files only');
      const prefix = field(header, 345, 155);
      const name = field(header, 0, 100);
      const member = prefix ? `${prefix}/${name}` : name;
      if (files.has(member)) throw new Error(`Duplicate native tar entry: ${member}`);
      if (files.size >= 20000) throw new Error('Too many native tar entries');
      const mode = octal(header, 100, 8);
      if (![0o644, 0o755].includes(mode)) throw new Error(`Invalid permissions for ${member}`);
      const size = octal(header, 124, 12);
      const hash = createHash('sha256');
      if (member === '.release.json' || member === 'manifest.json') {
        if (size > metadataLimit) throw new Error(`Metadata too large: ${member}`);
        const bytes = read(size);
        hash.update(bytes);
        const data = JSON.parse(bytes.toString('utf8'));
        if (member === '.release.json') release = data;
        else manifest = data;
      } else {
        for (let left = size; left > 0;) {
          const bytes = read(Math.min(left, buffer.length));
          if (left === size && executableEntries.includes(member)) heads.set(member, Buffer.from(bytes.subarray(0, 64)));
          hash.update(bytes);
          left -= bytes.length;
        }
      }
      if (read((block - size % block) % block).some(byte => byte !== 0)) throw new Error('Nonzero USTAR padding');
      files.set(member, { sha256: hash.digest('hex'), mode, size });
    }
    if (!read(block).equals(zero)) throw new Error('Missing USTAR end marker');
    while (offset < stat.size) {
      if (read(Math.min(stat.size - offset, buffer.length)).some(byte => byte !== 0)) throw new Error('Trailing data after USTAR end marker');
    }
    if (archive.digest('hex') !== expectedSha256) throw new Error('Native tar SHA-256 mismatch');
    const [os, arch] = typeof release?.platform === 'string' ? release.platform.split('/') : [];
    if (!parseHostVersion(release?.version) || !supportedTarget(os, arch) || release.platform !== `${os}/${arch}` ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(release.commit) || !parseReleasePayloadVersion(release.minClient)) {
      throw new Error('Invalid native release metadata');
    }
    const requiredFiles = { ...commonFiles, ...(os === 'linux' ? linuxUnits : { [PTY_ENTRY]: 0o755 }) };
    for (const [name, mode] of Object.entries(requiredFiles)) {
      const file = files.get(name);
      if (!file?.size) throw new Error(`Missing or empty native tar entry: ${name}`);
      if (file.mode !== mode) throw new Error(`Invalid permissions for ${name}`);
    }
    for (const name of files.keys()) {
      checkPath(name, requiredFiles);
      for (let i = name.indexOf('/'); i !== -1; i = name.indexOf('/', i + 1)) {
        if (files.has(name.slice(0, i))) throw new Error(`File used as directory: ${name}`);
      }
    }
    for (const [name, bytes] of heads) {
      if (os === 'linux') nativeElf(bytes, arch, name);
      else nativeMachO(bytes, name);
    }
    files.delete('manifest.json');
    const expanded = [...files.values()].reduce((sum, file) => sum + file.size, 0);
    if (manifest?.algorithm !== 'pf-tree-v1' || manifest.files !== files.size || manifest.expanded !== expanded || manifest.tree !== nativeTree(files)) {
      throw new Error('Native tar tree manifest mismatch');
    }
    if (![...files.keys()].some(name => /^web\/assets\/.*\.m?js$/.test(name)) ||
        ![...files.keys()].some(name => /^workflows\/[^/]+\/workflow\.yaml$/.test(name))) {
      throw new Error('Missing web JavaScript or a factory workflow');
    }
    return { release, manifest };
  } finally { closeSync(fd); }
}
