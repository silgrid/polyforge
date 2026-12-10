// Stage 1's component ZIP extractor, Node only: the host image has no python3 or unzip. The member rules are stage 0's
// (internal/bootloader extractZip); boot/test/vectors/zip-vectors.json holds the cases both must answer alike.
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createInflateRaw, crc32 } from 'node:zlib';

const maxEntries = 20000;
const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;

export class ZipRefusal extends Error {}
const refuse = why => { throw new ZipRefusal(why); };

async function readAt(handle, position, length) {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  if (bytesRead !== length) refuse('truncated');
  return buffer;
}

/** The end-of-central-directory record: exactly one archive, no ZIP64, no bytes before or after it. */
async function endRecord(handle, size) {
  if (size < 22) refuse('no end record');
  const tail = await readAt(handle, Math.max(0, size - 22 - 0xffff), Math.min(size, 22 + 0xffff));
  for (let at = tail.length - 22; at >= 0; at--) {
    if (tail.readUInt32LE(at) !== 0x06054b50 || at + 22 + tail.readUInt16LE(at + 20) !== tail.length) continue;
    const end = { disk: tail.readUInt16LE(at + 4), cdDisk: tail.readUInt16LE(at + 6), onDisk: tail.readUInt16LE(at + 8),
      entries: tail.readUInt16LE(at + 10), cdSize: tail.readUInt32LE(at + 12), cdOffset: tail.readUInt32LE(at + 16),
      offset: size - tail.length + at };
    if (end.disk || end.cdDisk || end.onDisk !== end.entries || end.entries === 0xffff || end.cdSize === 0xffffffff ||
        end.cdOffset === 0xffffffff || end.cdOffset + end.cdSize !== end.offset) refuse('end record');
    return end;
  }
  refuse('no end record');
}

function centralEntries(directory, count) {
  const entries = [];
  let at = 0;
  for (let index = 0; index < count; index++) {
    if (at + 46 > directory.length || directory.readUInt32LE(at) !== 0x02014b50) refuse('central directory');
    const nameLength = directory.readUInt16LE(at + 28);
    const extraLength = directory.readUInt16LE(at + 30);
    const commentLength = directory.readUInt16LE(at + 32);
    const end = at + 46 + nameLength + extraLength + commentLength;
    if (end > directory.length) refuse('central directory');
    entries.push({ flags: directory.readUInt16LE(at + 8), method: directory.readUInt16LE(at + 10), crc: directory.readUInt32LE(at + 16),
      compressed: directory.readUInt32LE(at + 20), size: directory.readUInt32LE(at + 24), disk: directory.readUInt16LE(at + 34),
      external: directory.readUInt32LE(at + 38), local: directory.readUInt32LE(at + 42),
      rawName: directory.subarray(at + 46, at + 46 + nameLength) });
    at = end;
  }
  if (at !== directory.length) refuse('central directory');
  return entries;
}

function memberName(raw) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(raw); } catch { return refuse('name encoding'); }
}

/** Whether a member may be written: a plain directory or file inside `root` (`bin/` holds pf and pf.mjs only). */
function allowed(name, entry, root, seen) {
  const directory = name.endsWith('/');
  const parts = name.replace(/\/$/, '').split('/');
  const kind = (entry.external >>> 16) & S_IFMT;
  if (Buffer.byteLength(name) > 512 || parts.length > 32 || parts.some(part => part === '' || part === '.' || part === '..')) return false;
  if ([...name].some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 || c === '\\' || c === ':')) return false;
  if (parts[0] !== root || (parts.length === 1 && !directory)) return false;
  if (parts[0] === 'bin' && parts.length > 1 && (directory || !['pf', 'pf.mjs'].includes(parts.slice(1).join('/')))) return false;
  if (kind !== 0 && kind !== (directory ? S_IFDIR : S_IFREG)) return false;
  if (entry.flags & 1 || (entry.method !== 0 && entry.method !== 8) || (directory && entry.size !== 0)) return false;
  return !seen.has(parts.join('/'));
}

/** A member's bytes as read: no more than its size, its size and CRC equal to the central directory's at the end. */
function checked(entry) {
  let length = 0;
  let crc = 0;
  return new Transform({
    transform(chunk, _encoding, done) {
      length += chunk.length;
      if (length > entry.size) return done(new ZipRefusal('member size'));
      crc = crc32(chunk, crc);
      done(null, chunk);
    },
    flush(done) { done(length === entry.size && crc === entry.crc ? null : new ZipRefusal('member size or CRC')); },
  });
}

/**
 * Extracts the component ZIP `file` under `tree` (every member inside `root`), at most `limit` bytes expanded and
 * 20000 members. Directories 0700, files 0700 when `bin/pf` or any exec bit is set, else 0600. Throws on any member
 * the rules refuse, a header that disagrees with the central directory, an overlap, or a CRC that does not match.
 */
export async function extractZip(file, tree, root, limit) {
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    const end = await endRecord(handle, size);
    if (end.entries > maxEntries) refuse('too many members');
    const entries = centralEntries(await readAt(handle, end.cdOffset, end.cdSize), end.entries);
    if (entries.reduce((sum, entry) => sum + entry.size, 0) > limit) refuse('archive limits');
    // Each member's local header and data, in file order, may neither overlap the next nor reach the directory.
    const spans = [];
    for (const entry of entries) {
      if (entry.disk) refuse('disk');
      const header = await readAt(handle, entry.local, 30);
      const nameLength = header.readUInt16LE(26);
      if (header.readUInt32LE(0) !== 0x04034b50 || header.readUInt16LE(6) !== entry.flags || header.readUInt16LE(8) !== entry.method ||
          !(await readAt(handle, entry.local + 30, nameLength)).equals(entry.rawName)) refuse('local header');
      entry.data = entry.local + 30 + nameLength + header.readUInt16LE(28);
      if (entry.method === 0 && entry.compressed !== entry.size) refuse('stored size');
      spans.push([entry.local, entry.data + entry.compressed]);
    }
    spans.sort((a, b) => a[0] - b[0]);
    for (let index = 0; index < spans.length; index++) {
      if (spans[index][1] > (index + 1 < spans.length ? spans[index + 1][0] : end.cdOffset)) refuse('overlapping members');
    }
    const seen = new Set();
    for (const entry of entries) {
      const name = memberName(entry.rawName);
      if (!allowed(name, entry, root, seen)) refuse('invalid member');
      const parts = name.replace(/\/$/, '').split('/');
      seen.add(parts.join('/'));
      const dest = join(tree, ...parts);
      if (name.endsWith('/')) {
        await mkdir(dest, { recursive: true, mode: 0o700 });
        continue;
      }
      await mkdir(join(dest, '..'), { recursive: true, mode: 0o700 });
      const source = entry.compressed === 0 ? [Buffer.alloc(0)]
        : createReadStream(file, { start: entry.data, end: entry.data + entry.compressed - 1 });
      await pipeline(source, ...(entry.method === 8 ? [createInflateRaw()] : []), checked(entry), createWriteStream(dest, { flags: 'wx', mode: 0o600 }));
      await chmod(dest, name === 'bin/pf' || ((entry.external >>> 16) & 0o111) ? 0o700 : 0o600);
    }
  } finally { await handle.close(); }
}
