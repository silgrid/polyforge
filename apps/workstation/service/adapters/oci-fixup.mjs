#!/usr/bin/env node
// oci-fixup.mjs [--quiet] [IN|-] [OUT|-] — completes a `docker save` archive into an OCI image layout (polyforge#323).
//
// Kiri's `docker save` (0.3.0; upstream by design) writes only manifest.json and blobs/sha256/*: no index.json, no
// oci-layout, no OCI image manifest, so tools that read only OCI layouts (buildx `oci-layout://`, the release's archive
// checks) cannot read it. This tool adds, per image of manifest.json, an OCI image manifest blob (config and layers as
// they are; a layer's media type from its first bytes), one index.json (platform from the image config) and oci-layout.
// The host's docker command runs it after every save: the station copies it beside Kiri's docker CLI and points
// ~/.local/bin/docker at a wrapper (container-engine-install.ts, linkCli). Not a station entry point: a plain file
// any process on the host may run, step agents included; it reads and writes only the files it is given.
//   - Every member of the input stays byte for byte (headers too: the input up to its end-of-archive blocks is copied
//     as is) and manifest.json is kept, so the config digest — the image ID — is unchanged and `docker load` works.
//   - Each referenced blob's sha256 must equal its blobs/sha256/<hex> name, else it refuses.
//   - An input that already has index.json (Docker >= 25, or an earlier run) passes through unchanged, so the same
//     command works on every engine.
//   - One index entry per OCI manifest (one image saved gives `.manifests | length == 1`): the first RepoTags entry that
//     is a tag names it; digest references (`name@sha256:...`) are not tags; no tag, no name annotations. The name is
//     the normalized reference Docker's own save writes (docker.io/library/busybox:1.37): Docker's containerd image
//     store loads a short name but never finds it again by that name.
//   - The output is reproducible: the added members have fixed headers (mtime 0, uid/gid 0, mode 0644).
// IN and OUT default to stdin and stdout ('-'). OUT as a file must not exist (created exclusively); standard output gets
// the whole archive or nothing (completed first in a temporary directory under TMPDIR, else /tmp). On a refusal, a
// failure or SIGINT/SIGTERM nothing of the run stays behind. One JSON line of summary goes to stderr (not with --quiet).
// Exit codes: 0 done; 1 refused (the archive is damaged: a digest that is not its name, a broken tar) or failed;
// 2 usage; 3 not completed, nothing written: the archive is not this layout (another engine's save, say; stderr says
// why, `oci-fixup: not completed: <reason>`); 130 / 143 interrupted by SIGINT / SIGTERM.
// Single file, Node standard library only: run it on its own or import ociFixup().
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';

export const OCI_INDEX = 'application/vnd.oci.image.index.v1+json';
export const OCI_MANIFEST = 'application/vnd.oci.image.manifest.v1+json';
export const OCI_CONFIG = 'application/vnd.oci.image.config.v1+json';
const OCI_LAYOUT = Buffer.from('{"imageLayoutVersion":"1.0.0"}');
const BLOCK = 512;
// JSON members (manifest.json, index.json, configs: their first byte is '{' or '[') up to this size are kept in memory; nothing
// else is. A bigger config is refused.
const KEEP_LIMIT = 4 * 1024 * 1024;
const META_LIMIT = 1024 * 1024;     // pax / GNU long-name data
const TRAILER_LIMIT = 1024 * 1024;  // bytes after the first end-of-archive block
const blobPath = /^blobs\/sha256\/([0-9a-f]{64})$/;

/** A refusal. `layout`: the archive is not the layout this tool completes (another engine's save, say) — not damage. */
export class FixupError extends Error {
  constructor(message, { layout = false } = {}) { super(message); this.layout = layout; }
}
const fail = message => { throw new FixupError(message); };
const other = message => { throw new FixupError(message, { layout: true }); };

function tarNumber(field, what) {
  if (field[0] & 0x80) {   // base-256 (GNU, sizes ≥ 8 GiB)
    let value = BigInt(field[0] & 0x7f);
    for (let i = 1; i < field.length; i++) value = (value << 8n) | BigInt(field[i]);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) fail(`tar: ${what} too large`);
    return Number(value);
  }
  const text = field.toString('latin1').replace(/\0.*$/s, '').trim();
  if (text === '') return 0;
  if (!/^[0-7]+$/.test(text)) fail(`tar: bad ${what} field`);
  return parseInt(text, 8);
}

function parsePax(data) {
  const records = {};
  for (let at = 0; at < data.length;) {
    const space = data.indexOf(0x20, at);
    const length = space > at ? Number(data.subarray(at, space).toString('latin1')) : NaN;
    if (!Number.isSafeInteger(length) || length <= space - at || at + length > data.length) fail('tar: bad pax record');
    const record = data.subarray(space + 1, at + length - 1).toString('utf8');
    const eq = record.indexOf('=');
    if (eq < 0) fail('tar: bad pax record');
    records[record.slice(0, eq)] = record.slice(eq + 1);
    at += length;
  }
  return records;
}

const normalize = name => name.replace(/^(\.\/)+/, '').replace(/\/+$/, '');

/** Streaming reader: every member's name, type, size, sha256 and first bytes; small JSON members' bytes. */
class TarScan {
  constructor(emit) {
    this.emit = emit;          // emit(buffer): the input's bytes up to its end-of-archive blocks, in order
    this.members = new Map();  // name → { type, size, sha256, head, data }
    this.state = 'header';
    this.pending = [];
    this.pendingLength = 0;
    this.pax = null;
    this.longName = null;
    this.trailer = [];
    this.trailerLength = 0;
  }

  async push(chunk) {
    let off = 0;
    while (off < chunk.length) {
      if (this.state === 'end') {
        this.trailerLength += chunk.length - off;
        if (this.trailerLength > TRAILER_LIMIT) fail('tar: too much data after the end-of-archive blocks');
        this.trailer.push(chunk.subarray(off));
        return;
      }
      if (this.state === 'header') {
        const take = Math.min(BLOCK - this.pendingLength, chunk.length - off);
        this.pending.push(chunk.subarray(off, off + take));
        this.pendingLength += take;
        off += take;
        if (this.pendingLength === BLOCK) {
          const block = Buffer.concat(this.pending);
          this.pending = [];
          this.pendingLength = 0;
          if (block.every(byte => byte === 0)) {
            if (this.pax || this.longName !== null) fail('tar: an extended header without its member');
            this.state = 'end';
            this.trailer.push(block);
            this.trailerLength = BLOCK;
          } else {
            this.header(block);
            await this.emit(block);
          }
        }
        continue;
      }
      const take = Math.min(this.remaining, chunk.length - off);
      const piece = chunk.subarray(off, off + take);
      off += take;
      this.remaining -= take;
      if (this.state === 'data') this.data(piece);
      await this.emit(piece);
      if (this.remaining === 0) {
        if (this.state === 'data') this.finishMember();
        if (this.state === 'data' && this.pad) { this.state = 'pad'; this.remaining = this.pad; } else this.state = 'header';
      }
    }
  }

  header(block) {
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : block[i];
    if (tarNumber(block.subarray(148, 156), 'checksum') !== sum) fail('tar: header checksum mismatch');
    if (block.subarray(257, 262).toString('latin1') !== 'ustar') other('tar: not a ustar/pax header');
    const field = (offset, length) => block.subarray(offset, offset + length).toString('utf8').replace(/\0.*$/s, '');
    const type = block[156] === 0 ? '0' : String.fromCharCode(block[156]);
    const rawSize = tarNumber(block.subarray(124, 136), 'size');
    let member;
    if (type === 'x' || type === 'g' || type === 'L') {
      if (rawSize > META_LIMIT) fail('tar: extended header too large');
      member = { meta: type, size: rawSize, parts: [] };
    } else {
      const pax = this.pax ?? {};
      const size = pax.size !== undefined ? Number(pax.size) : rawSize;
      if (!Number.isSafeInteger(size) || size < 0) fail('tar: bad pax size');
      const prefix = field(345, 155);
      const name = normalize(pax.path ?? this.longName ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100)));
      this.pax = null;
      this.longName = null;
      if (this.members.has(name)) fail(`tar: ${name} appears twice`);
      // Links, devices, directories and FIFOs carry no data whatever their size field says (POSIX: any other type does).
      const dataSize = '123456'.includes(type) ? 0 : size;
      member = { name, type, size: dataSize, hash: createHash('sha256'), head: Buffer.alloc(0), keep: null, kept: 0 };
    }
    this.current = member;
    this.remaining = member.size;
    this.pad = (BLOCK - (member.size % BLOCK)) % BLOCK;
    this.state = 'data';
    if (member.size === 0) { this.finishMember(); this.state = 'header'; }
  }

  data(piece) {
    const m = this.current;
    if (m.meta) { m.parts.push(piece); return; }
    m.hash.update(piece);
    if (m.head.length < 8) m.head = Buffer.concat([m.head, piece.subarray(0, 8 - m.head.length)]);
    if (m.keep === null) m.keep = m.size <= KEEP_LIMIT && (piece[0] === 0x7b || piece[0] === 0x5b) ? [] : false;
    if (m.keep) m.keep.push(piece);
  }

  finishMember() {
    const m = this.current;
    this.current = null;
    if (m.meta === 'x') this.pax = parsePax(Buffer.concat(m.parts));
    else if (m.meta === 'L') this.longName = Buffer.concat(m.parts).toString('utf8').replace(/\0+$/, '');
    else if (!m.meta) {
      this.members.set(m.name, {
        type: m.type, size: m.size, sha256: m.hash.digest('hex'), head: m.head, data: m.keep ? Buffer.concat(m.keep) : null,
      });
    }
  }

  end() {
    if (this.state !== 'end') fail('tar: the input ended before its end-of-archive blocks');
    return Buffer.concat(this.trailer);
  }
}

function layerMediaType(head) {
  if (head[0] === 0x1f && head[1] === 0x8b) return 'application/vnd.oci.image.layer.v1.tar+gzip';
  if (head.subarray(0, 4).equals(Buffer.from([0x28, 0xb5, 0x2f, 0xfd]))) return 'application/vnd.oci.image.layer.v1.tar+zstd';
  return 'application/vnd.oci.image.layer.v1.tar';
}

function octal(block, offset, length, value) {
  block.write(`${value.toString(8).padStart(length - 1, '0')}\0`, offset, length, 'latin1');
}

/** One fixed ustar member (the names this tool adds are short ASCII). */
function member(name, data) {
  const block = Buffer.alloc(BLOCK);
  block.write(name, 0, 100, 'latin1');
  octal(block, 100, 8, 0o644);
  octal(block, 108, 8, 0);
  octal(block, 116, 8, 0);
  octal(block, 124, 12, data.length);
  octal(block, 136, 12, 0);
  block.fill(0x20, 148, 156);
  block.write('0', 156, 1, 'latin1');
  block.write('ustar\0', 257, 6, 'latin1');
  block.write('00', 263, 2, 'latin1');
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'latin1');
  return [block, data, Buffer.alloc((BLOCK - (data.length % BLOCK)) % BLOCK)];
}

function parseJson(bytes, what) {
  try { return JSON.parse(bytes.toString('utf8')); } catch { return other(`${what} is not valid JSON`); }
}

/** The OCI additions for a scanned archive without index.json: [{ name, data }] and the index's descriptors. */
function plan(members) {
  if (members.has('oci-layout')) other('the archive has oci-layout but no index.json');
  const regular = name => {
    const m = members.get(name);
    if (!m) other(`${name} is missing`);
    if (m.type !== '0' && m.type !== '7') other(`${name} is not a regular file`);
    return m;
  };
  const top = regular('manifest.json');
  if (!top.data) other('manifest.json is not a JSON array of at most 4 MiB');
  const images = parseJson(top.data, 'manifest.json');
  if (!Array.isArray(images) || images.length === 0) other('manifest.json lists no image');
  const blob = path => {
    const hex = typeof path === 'string' ? blobPath.exec(path)?.[1] : undefined;
    if (!hex) other(`${JSON.stringify(path)} is not a blobs/sha256/<hex> member (not the layout this tool completes)`);
    const m = regular(path);
    if (m.sha256 !== hex) fail(`${path}: content digest sha256:${m.sha256} does not match its name`);
    return { digest: `sha256:${hex}`, size: m.size, head: m.head, data: m.data };
  };
  const added = [];
  const manifests = [];
  const seen = new Set();
  for (const image of images) {
    if (!image || !Array.isArray(image.Layers)) other('a manifest.json entry has no Layers list');
    const config = blob(image.Config);
    if (!config.data) other(`${image.Config}: the image config is not JSON of at most 4 MiB`);
    const { os, architecture, variant } = parseJson(config.data, image.Config);
    if (typeof os !== 'string' || !os || typeof architecture !== 'string' || !architecture) {
      other(`${image.Config}: the image config names no os and architecture`);
    }
    const manifest = {
      schemaVersion: 2,
      mediaType: OCI_MANIFEST,
      config: { mediaType: OCI_CONFIG, digest: config.digest, size: config.size },
      layers: image.Layers.map(path => {
        const layer = blob(path);
        return { mediaType: layerMediaType(layer.head), digest: layer.digest, size: layer.size };
      }),
    };
    const bytes = Buffer.from(JSON.stringify(manifest));
    const hex = createHash('sha256').update(bytes).digest('hex');
    if (seen.has(hex)) continue;
    seen.add(hex);
    const path = `blobs/sha256/${hex}`;
    if (members.has(path)) blob(path); else added.push({ name: path, data: bytes });
    const platform = { architecture, os, ...(typeof variant === 'string' && variant && { variant }) };
    const tag = (Array.isArray(image.RepoTags) ? image.RepoTags : []).find(t => typeof t === 'string' && t && !t.includes('@'));
    const last = tag?.slice(tag.lastIndexOf('/') + 1);
    manifests.push({
      mediaType: OCI_MANIFEST, digest: `sha256:${hex}`, size: bytes.length, platform,
      ...(tag && { annotations: {
        'io.containerd.image.name': containerdName(tag),
        'org.opencontainers.image.ref.name': last.includes(':') ? last.slice(last.lastIndexOf(':') + 1) : 'latest',
      } }),
    });
  }
  added.push({ name: 'index.json', data: Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: OCI_INDEX, manifests })) });
  added.push({ name: 'oci-layout', data: OCI_LAYOUT });
  return { added, manifests };
}

/** `tag` as Docker normalizes a reference: docker.io and library/ for a familiar name, :latest when it has no tag. */
export function containerdName(tag) {
  const slash = tag.indexOf('/');
  const first = slash < 0 ? '' : tag.slice(0, slash);
  let domain = 'docker.io';
  let path = tag;
  if (first && (first.includes('.') || first.includes(':') || first === 'localhost')) {
    domain = first === 'index.docker.io' ? 'docker.io' : first;
    path = tag.slice(slash + 1);
  }
  if (domain === 'docker.io' && !path.includes('/')) path = `library/${path}`;
  const last = path.slice(path.lastIndexOf('/') + 1);
  return `${domain}/${path}${last.includes(':') ? '' : ':latest'}`;
}

const summarize = manifests => manifests.map(d => ({
  digest: d.digest,
  platform: d.platform ? [d.platform.os, d.platform.architecture, d.platform.variant].filter(Boolean).join('/') : null,
  name: d.annotations?.['io.containerd.image.name'] ?? null,
}));

/**
 * Reads a docker-save tar from `input` (an async iterable of Buffers, e.g. a Readable) and writes it to `write`
 * (async (buffer) => void), completed into an OCI image layout — or unchanged when it already has index.json.
 * Answers { passthrough, manifests: [{ digest, platform, name }] }; throws FixupError when it refuses.
 */
export async function ociFixup(input, write) {
  const scan = new TarScan(write);
  for await (const chunk of input) await scan.push(chunk);
  const trailer = scan.end();
  const index = scan.members.get('index.json');
  if (index) {
    await write(trailer);
    const parsed = index.data ? (() => { try { return JSON.parse(index.data.toString('utf8')); } catch { return null; } })() : null;
    return { passthrough: true, manifests: Array.isArray(parsed?.manifests) ? summarize(parsed.manifests) : null };
  }
  if (!trailer.every(byte => byte === 0)) fail('tar: data after the end-of-archive blocks');
  const { added, manifests } = plan(scan.members);
  for (const { name, data } of added) for (const part of member(name, data)) await write(part);
  await write(Buffer.alloc(2 * BLOCK));
  return { passthrough: false, manifests: summarize(manifests) };
}

/** A write function for a Writable that honours backpressure and surfaces the stream's error. */
function writer(stream) {
  let error = null;
  stream.on('error', e => { error ??= e; });
  return async buffer => {
    if (error) throw error;
    // once() rejects on 'error' meanwhile and removes its listeners either way.
    if (buffer.length && !stream.write(buffer)) await once(stream, 'drain');
  };
}

export async function main(argv = process.argv.slice(2)) {
  const usage = 'usage: oci-fixup.mjs [--quiet] [IN.tar|-] [OUT.tar|-]  (default: stdin to stdout)';
  const quiet = argv[0] === '--quiet';
  const paths = quiet ? argv.slice(1) : argv;
  if (paths.length > 2 || paths.some(a => a !== '-' && a.startsWith('-'))) { process.stderr.write(`${usage}\n`); return 2; }
  const [inPath = '-', outPath = '-'] = paths;
  if (outPath === '-' && process.stdout.isTTY) { process.stderr.write(`oci-fixup: refusing to write a tar to a terminal\n${usage}\n`); return 2; }
  let stage = null;
  let target = outPath;
  let created = false;   // target exists because this run created it (flags wx): only then is it removed
  let opening = null;    // the output's open while it is in flight on the thread pool
  const cleanup = () => {
    if (created && !stage) rmSync(target, { force: true });
    if (stage) rmSync(stage, { recursive: true, force: true });
  };
  // Interrupted: nothing of this run stays behind; the exit code says which signal (128 + its number). The handlers
  // are in place before anything is made, and an open in flight is waited for: the file it makes is removed too, and
  // a directory is never removed while a file is being created in it.
  const signals = { SIGINT: 130, SIGTERM: 143 };
  const onSignal = signal => {
    const leave = () => {
      try { cleanup(); } catch (error) { process.stderr.write(`oci-fixup: ${error?.message ?? error}\n`); }
      process.exit(signals[signal]);
    };
    if (opening) opening.then(leave, leave); else leave();
  };
  for (const signal of Object.keys(signals)) process.once(signal, onSignal);
  let input;
  let output;
  try {
    // Standard output gets the whole archive or nothing: it is completed in a temporary file first.
    if (outPath === '-') {
      stage = mkdtempSync(join(process.env.TMPDIR || '/tmp', 'oci-fixup-'));
      target = join(stage, 'out.tar');
    }
    // The input opens first: one that cannot be read creates no output.
    input = inPath === '-' ? process.stdin : createReadStream(inPath);
    if (input !== process.stdin) await once(input, 'open');
    output = createWriteStream(target, { flags: 'wx' });
    opening = once(output, 'open').then(() => { created = true; });
    await opening;
    opening = null;
    const result = await ociFixup(input, writer(output));
    output.end();
    await once(output, 'close');
    if (stage) {
      const write = writer(process.stdout);
      for await (const chunk of createReadStream(target)) await write(chunk);
      rmSync(stage, { recursive: true, force: true });
    }
    if (!quiet) process.stderr.write(`${JSON.stringify({ out: outPath, ...result })}\n`);
    return 0;
  } catch (error) {
    output?.destroy();
    input?.destroy();
    cleanup();
    if (error instanceof FixupError && error.layout) {
      process.stderr.write(`oci-fixup: not completed: ${error.message}\n`);
      return 3;
    }
    process.stderr.write(`oci-fixup: ${error instanceof FixupError ? error.message : error?.message ?? error}\n`);
    return 1;
  } finally {
    for (const signal of Object.keys(signals)) process.off(signal, onSignal);
  }
}

if (import.meta.main) process.exitCode = await main();
