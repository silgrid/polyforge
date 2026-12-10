// A ZIP writer for tests, Node only (no python3 or zip in a minimal image): the component ZIPs the fixtures publish and
// the ZIP vectors (vectors/make-zip-vectors.mjs). Writes what package.mjs's writer writes — a local header and data per
// member, then the central directory and its end record, no ZIP64, no data descriptor — and lets a vector bend one
// field at a time.
import { crc32, deflateRawSync } from 'node:zlib';

/**
 * A ZIP of `members`, each {name, data (string or Buffer), mode (the Unix st_mode, e.g. 0o100644), method: 'deflate'
 * (default) or 'store', and the bends: flags (general purpose bits), crc (a wrong CRC), localName (another name in the
 * local header), size (another uncompressed size in the central directory), methodCode (a raw method number)}.
 */
export function zipBytes(members) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const member of members) {
    const name = Buffer.from(member.name, 'utf8');
    const localName = member.localName === undefined ? name : Buffer.from(member.localName, 'utf8');
    const data = Buffer.isBuffer(member.data) ? member.data : Buffer.from(member.data ?? '', 'utf8');
    const stored = member.method === 'store';
    const body = stored ? data : deflateRawSync(data);
    const method = member.methodCode ?? (stored ? 0 : 8);
    const flags = (member.flags ?? 0) | (/[^\x00-\x7f]/.test(member.name) ? 0x800 : 0);
    const crc = member.crc ?? crc32(data);
    const size = member.size ?? data.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(localName.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, localName, body);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(0x0314, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(flags, 8);
    entry.writeUInt16LE(method, 10);
    entry.writeUInt16LE(0, 12);
    entry.writeUInt16LE(0x21, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(body.length, 20);
    entry.writeUInt32LE(size, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(((member.mode ?? 0o100644) << 16) >>> 0, 38);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, name);
    offset += local.length + localName.length + body.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(members.length, 8);
  end.writeUInt16LE(members.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
