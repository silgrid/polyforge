// Where 「新建 Docker 主机」 downloads the Linux host installer from: the Bundle channel origin baked into this Mac's
// own host image (/opt/polyforge/bootstrap/channel.json, workstation/kiri/Containerfile) and the version of that
// image. The image is the `docker image save` archive the app starts the local host from, read here without Docker.
import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { INSTALLER_DIR } from '../shared/workstation-install.ts';

export const CHANNEL_PATH = 'opt/polyforge/bootstrap/channel.json';
/**
 * The Bundle version of the image's embedded seed (workstation/bundle/runtime.mjs seedVersion): every released Kiri
 * image writes it (PF_BUNDLE_VERSION in workstation/kiri/Containerfile, or the signed Bundle ZIP that replaces the
 * seed), so it needs no update-config.json.
 */
export const BUNDLE_VERSION_PATH = 'opt/polyforge/bootstrap/seed/bundle-version';
const block = 512;
const installerVersion = /^v\d+\.\d+\.\d+(?:-(?:dev|gmi)\.\d+)?$/;

type Entry = { name: string; type: string; offset: number; size: number };

function text(bytes: Buffer, start: number, length: number) {
  const field = bytes.subarray(start, start + length);
  const end = field.indexOf(0);
  return field.subarray(0, end < 0 ? field.length : end).toString('utf8');
}

function octal(bytes: Buffer, start: number, length: number) {
  // GNU base-256 for sizes over 8 GiB: the high bit of the first byte is set.
  if (bytes[start] & 0x80) {
    let value = 0;
    for (let i = start + 1; i < start + length; i++) value = value * 256 + bytes[i];
    return value;
  }
  const value = Number.parseInt(text(bytes, start, length).trim() || '0', 8);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid tar entry size.');
  return value;
}

const clean = (name: string) => name.replace(/^(?:\.\/|\/)+/, '');

async function read(file: FileHandle, offset: number, size: number) {
  const bytes = Buffer.alloc(size);
  const { bytesRead } = await file.read(bytes, 0, size, offset);
  if (bytesRead !== size) throw new Error('Truncated tar archive.');
  return bytes;
}

/** The entries of the tar that spans [start, end) of `file`, reading headers only; PAX and GNU long names apply. */
async function* entries(file: FileHandle, start: number, end: number): AsyncGenerator<Entry> {
  let position = start;
  let longName: string | undefined;
  while (position + block <= end) {
    const header = await read(file, position, block);
    if (header.every(byte => byte === 0)) return;
    const size = octal(header, 124, 12);
    const type = String.fromCharCode(header[156] || 0x30);
    const offset = position + block;
    position = offset + Math.ceil(size / block) * block;
    if (position > end) throw new Error('Truncated tar archive.');
    if (type === 'x' || type === 'L') {
      if (size > 64 * 1024) throw new Error('Tar header too large.');
      const data = await read(file, offset, size);
      if (type === 'L') longName = text(data, 0, size);
      else {
        const path = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString('utf8'));
        if (path) longName = path[1];
      }
      continue;
    }
    if (type === 'g') continue;
    const magic = header.subarray(257, 262).toString('latin1');
    const prefix = magic === 'ustar' ? text(header, 345, 155) : '';
    const name = longName ?? (prefix ? `${prefix}/${text(header, 0, 100)}` : text(header, 0, 100));
    longName = undefined;
    yield { name: clean(name), type, offset, size };
  }
}

/**
 * The whiteouts that remove `path` from the layers below theirs (OCI image layer spec): `.wh.<name>` for the path or
 * one of its directories, and the opaque marker `<dir>/.wh..wh..opq` of one of its directories. A release image
 * replaces the seed that way (`rm -rf seed` and a new COPY), so an older layer's file must not show through.
 */
function whiteouts(path: string) {
  const parts = path.split('/');
  const names = new Set<string>();
  for (let i = 0; i < parts.length; i++) {
    const parent = parts.slice(0, i).join('/');
    names.add(`${parent ? `${parent}/` : ''}.wh.${parts[i]}`);
    if (i < parts.length - 1) names.add(`${parts.slice(0, i + 1).join('/')}/.wh..wh..opq`);
  }
  return names;
}

/**
 * The bytes of `path` (relative to the image root) in the `docker image save` archive `archive`: the topmost layer
 * that holds it as a regular file wins, unless a layer above it removed it. Undefined when no layer has it, a layer
 * above removed it, or a layer is compressed (docker save writes them uncompressed). Throws for a damaged archive.
 */
export async function readImageFile(archive: string, path: string, limit = 64 * 1024): Promise<Buffer | undefined> {
  const file = await open(archive, 'r');
  try {
    const { size } = await file.stat();
    const outer = new Map<string, Entry>();
    for await (const entry of entries(file, 0, size)) outer.set(entry.name, entry);
    const manifest = outer.get('manifest.json');
    if (!manifest || manifest.size > 1024 * 1024) throw new Error('The image archive has no manifest.');
    const layers = JSON.parse((await read(file, manifest.offset, manifest.size)).toString('utf8'))?.[0]?.Layers;
    if (!Array.isArray(layers) || layers.some(layer => typeof layer !== 'string' || !outer.has(clean(layer)))) {
      throw new Error('Invalid image manifest.');
    }
    const removals = whiteouts(path);
    for (const name of [...layers].reverse()) {
      const layer = outer.get(clean(name))!;
      if (layer.size >= 2 && (await read(file, layer.offset, 2)).equals(Buffer.from([0x1f, 0x8b]))) return undefined;
      let found: Entry | undefined;
      let removed = false;
      for await (const entry of entries(file, layer.offset, layer.offset + layer.size)) {
        if (entry.name === path) found = entry;
        else if (removals.has(entry.name)) removed = true;
      }
      // A layer's own entries survive its whiteouts; only the layers below lose the file.
      if (!found && removed) return undefined;
      if (!found) continue;
      if ((found.type !== '0' && found.type !== '\0') || found.size > limit) return undefined;
      return read(file, found.offset, found.size);
    }
    return undefined;
  } finally { await file.close(); }
}

export type InstallerSource = { url: string; version: string };

/**
 * The installer bundle for `version` (a Kiri image's Bundle version such as 0.3.0-dev.19) on the channel named in
 * `channel` (channel.json's bytes): `<origin>/install/polyforge-host-installer-v<version>.tar.gz`. Null when either is
 * missing or not what the installer and the channel server accept.
 */
export function installerSource(channel: Buffer | undefined, version: string | null | undefined): InstallerSource | null {
  if (!channel || typeof version !== 'string') return null;
  const tag = `v${version}`;
  if (!installerVersion.test(tag)) return null;
  let origin: unknown;
  try { origin = JSON.parse(channel.toString('utf8'))?.origin; } catch { return null; }
  const url = typeof origin === 'string' ? URL.parse(origin) : null;
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:') || url.origin !== origin) return null;
  return { url: `${url.origin}/install/${INSTALLER_DIR}-${tag}.tar.gz`, version: tag };
}

/**
 * The installer source of the image in `archive`, read from the image alone: its channel, and the Bundle version its
 * seed carries (BUNDLE_VERSION_PATH). Null for an image without either.
 */
export async function imageInstallerSource(archive: string): Promise<InstallerSource | null> {
  const channel = await readImageFile(archive, CHANNEL_PATH);
  if (!channel) return null;
  const version = await readImageFile(archive, BUNDLE_VERSION_PATH, 256);
  return installerSource(channel, version?.toString('utf8').trim());
}
