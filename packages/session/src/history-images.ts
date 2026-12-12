// The history's pictures (owner 2026-12-04): the images of a user message and of a tool result are kept as files under
// the session's directory, `images/<sha256>.<ext>`, so a page shows them after a reload; the history row keeps their
// reference. SessionStore.saveImage keeps one (store.ts); the route below serves it to the session's own page.
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import type { ImageAttachment } from './adapters/types.ts';
import { HttpError, record } from '../../../apps/workstation/service/http.ts';
import type { RouteHandler } from '../../../apps/workstation/service/workspace-index.ts';

export type ImageMime = ImageAttachment['mimeType'];
/** A kept image: its file is `images/<sha256>.<ext>` in the session's directory; the pixel size when its header gives it. */
export type StoredImage = { type: 'image'; sha256: string; mimeType: ImageMime; size: number; width?: number; height?: number };
/** An image left out over a limit: the row says why (`too-large`: over maxHistoryImageBytes; `session-limit`: the session is full). */
export type OmittedImage = { type: 'image'; omitted: 'too-large' | 'session-limit' };
/** A history row's image: kept, left out with its reason, or the bare marker (a row of an older version, an unreadable image). */
export type HistoryImage = StoredImage | OmittedImage | { type: 'image' };
/** An image as a runtime reports it: base64 `data` and its type (Pi's image block; Claude's `source` gives the same two). */
export type RawImage = { mimeType: string; data: string };

/** The largest image kept, decoded: as `file-image` reads a session file (files.ts). */
export const maxHistoryImageBytes = 5 * 1024 * 1024;
/** What a session's images may take together; a new one past it is left out. Repeats and a fork's copies cost nothing new. */
export const maxSessionImageBytes = 100 * 1024 * 1024;
/** The most images one tool result keeps. */
export const maxToolImages = 16;

const extensions: Record<ImageMime, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const mimes = new Map(Object.entries(extensions).map(([mime, extension]) => [extension, mime as ImageMime]));
export const isImageMime = (value: unknown): value is ImageMime => typeof value === 'string' && Object.hasOwn(extensions, value);
/** A kept image's file name. */
export const imageFile = (image: Pick<StoredImage, 'sha256' | 'mimeType'>) => `${image.sha256}.${extensions[image.mimeType]}`;
/** The names imageFile gives: what the route takes, so no other name — and no path — ever reaches the disk. */
export const imageFileName = /^[0-9a-f]{64}\.(?:png|jpg|gif|webp)$/;
const side = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 1_000_000;

/** A history row's image in the projection's shape: a reference or a reason as this version writes them, else the marker. */
export function historyImage(value: unknown): HistoryImage {
  const block = record(value);
  const { sha256, mimeType, size, width, height, omitted } = block ?? {};
  if (typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256) && isImageMime(mimeType) &&
      typeof size === 'number' && Number.isSafeInteger(size) && size > 0 && size <= maxHistoryImageBytes) {
    return { type: 'image', sha256, mimeType, size, ...(side(width) && side(height) ? { width, height } : {}) };
  }
  if (omitted === 'too-large' || omitted === 'session-limit') return { type: 'image', omitted };
  return { type: 'image' };
}

/** A tool result's images as its row keeps them: the references and reasons among `values`, at most maxToolImages. */
export function toolImages(values: unknown): (StoredImage | OmittedImage)[] {
  if (!Array.isArray(values)) return [];
  return values.map(historyImage).filter((image): image is StoredImage | OmittedImage => 'sha256' in image || 'omitted' in image)
    .slice(0, maxToolImages);
}

/** The image of a runtime's image block: Pi's `{data, mimeType}`, or Claude's `{source: {type: 'base64', media_type, data}}`. */
export function rawImage(value: unknown): RawImage | undefined {
  const block = record(value);
  const source = record(block?.source);
  const [mimeType, data] = source ? [source.type === 'base64' ? source.media_type : undefined, source.data] : [block?.mimeType, block?.data];
  return typeof mimeType === 'string' && typeof data === 'string' ? { mimeType, data } : undefined;
}

/**
 * A runtime's image blocks kept through `save` (RuntimeInput.saveImage), each in place as what save answers; without
 * save, or for a block that is no image of bytes, the bare marker.
 */
export function keepImage(block: unknown, save?: (image: RawImage) => HistoryImage): HistoryImage {
  const image = rawImage(block);
  return image && save ? save(image) : { type: 'image' };
}

/** An image's pixel size as its header gives it plainly (PNG IHDR, GIF screen, a JPEG frame, WebP's three headers). */
export function imageSize(bytes: Buffer, mimeType: ImageMime): { width: number; height: number } | undefined {
  const size = (width: number, height: number) => side(width) && side(height) ? { width, height } : undefined;
  switch (mimeType) {
    case 'image/png':
      return bytes.length >= 24 && bytes.toString('latin1', 12, 16) === 'IHDR' ? size(bytes.readUInt32BE(16), bytes.readUInt32BE(20)) : undefined;
    case 'image/gif':
      return bytes.length >= 10 ? size(bytes.readUInt16LE(6), bytes.readUInt16LE(8)) : undefined;
    case 'image/webp': {
      if (bytes.length < 25) return;
      const chunk = bytes.toString('latin1', 12, 16);
      if (chunk === 'VP8X' && bytes.length >= 30) return size(bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1);
      if (chunk === 'VP8L' && bytes[20] === 0x2f) {
        const bits = bytes.readUInt32LE(21);
        return size((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
      }
      if (chunk === 'VP8 ' && bytes.length >= 30 && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
        return size(bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff);
      }
      return;
    }
    case 'image/jpeg': {
      // Segments from after SOI to the first frame header (SOF0–SOF15 but DHT, JPG and DAC); scan data ends the search.
      let at = 2;
      while (at + 4 <= bytes.length && bytes[at] === 0xff) {
        const marker = bytes[at + 1];
        if (marker === 0xff) { at++; continue; }
        if (marker === 0xd9 || marker === 0xda) return;
        if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { at += 2; continue; }
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return at + 9 <= bytes.length ? size(bytes.readUInt16BE(at + 7), bytes.readUInt16BE(at + 5)) : undefined;
        }
        at += 2 + bytes.readUInt16BE(at + 2);
      }
      return;
    }
  }
}

/**
 * GET or HEAD /api/sessions/<id>/images/<sha256>.<ext>: one of session `id`'s history images, behind the host login as
 * the other session routes. Only a name imageFile gives is taken (400 otherwise), and only from that session's own
 * `images/` directory (`path` answers undefined for an unknown session: 404); the file is opened without following a
 * link. Its content never changes under its name: the reply is cached for a year, with the sha256 as its ETag.
 */
export function sessionImageRoute(path: (id: string, name: string) => string | undefined): RouteHandler {
  return async (req, res, url, { verify }) => {
    const match = /^\/api\/sessions\/([A-Za-z0-9_-]{1,128})\/images\/([^/]*)$/.exec(url.pathname);
    if (!match) return false;
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed.');
    const [, id, name] = match;
    if (!imageFileName.test(name)) throw new HttpError(400, 'Invalid image name.');
    const file = path(id, name);
    if (!file) throw new HttpError(404, 'Session not found.');
    let bytes: Buffer;
    try {
      await using handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      const stats = await handle.stat();
      if (!stats.isFile() || stats.size > maxHistoryImageBytes) throw new HttpError(404, 'Image not found.');
      bytes = await handle.readFile();
    } catch (error) {
      if (error instanceof HttpError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR') throw new HttpError(404, 'Image not found.');
      throw error;
    }
    verify();
    const etag = `"${name.slice(0, 64)}"`;
    const headers = { etag, 'cache-control': 'private, max-age=31536000, immutable', 'x-content-type-options': 'nosniff' };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers).end();
      return true;
    }
    res.writeHead(200, { ...headers, 'content-type': mimes.get(name.slice(65))!, 'content-length': String(bytes.length) });
    res.end(req.method === 'HEAD' ? undefined : bytes);
    return true;
  };
}
