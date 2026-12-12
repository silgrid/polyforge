// The image zoom's arithmetic and names (ImageZoom.tsx): no DOM here. A view is the image's scale (1 = its own pixels)
// and its top-left corner in the stage; the frame is the part of the stage the image fits into (under the toolbar).
// An image is a picture's size too: a vector one (a diagram, an SVG file) also fits when that makes it larger.
import type { ImageAttachment } from '../../../../packages/contract/src/index.ts';

export type ImageMime = ImageAttachment['mimeType'];
export type Size = { width: number; height: number };
/** The image's own size; `vector`: a picture drawn at any size (an SVG), so its fit may be larger than its own size. */
export type ImageSize = Size & { vector?: boolean };
export type Point = { x: number; y: number };
export type Frame = { left: number; top: number; width: number; height: number };
export type View = { scale: number; x: number; y: number };

const extensions: Record<ImageMime, readonly string[]> = {
  'image/png': ['png'], 'image/jpeg': ['jpg', 'jpeg'], 'image/gif': ['gif'], 'image/webp': ['webp'],
};
const isMime = (value: unknown): value is ImageMime => typeof value === 'string' && Object.hasOwn(extensions, value);

/**
 * The scale that shows the whole image in the frame: never above its own size (pi-web's max-width/max-height 100%), but
 * a vector picture fills the frame (pi-web's diagram zoom: the picture as wide as the window).
 */
function fitScale(image: ImageSize, frame: Size): number {
  if (!(image.width > 0 && image.height > 0 && frame.width > 0 && frame.height > 0)) return 1;
  const fit = Math.min(frame.width / image.width, frame.height / image.height);
  return image.vector ? fit : Math.min(1, fit);
}

/** The zoom's range: from the fit up to 4× the image's own pixels, or 8× the fit for a small image. */
export function zoomLimits(image: ImageSize, frame: Size) {
  const min = fitScale(image, frame);
  return { min, max: Math.max(4, min * 8) };
}

/**
 * Keeps the image where it can be seen: along an axis where it is smaller than the frame it sits centred, where it is
 * larger it covers the frame (its edges never inside the frame's), so a drag cannot move it out of sight.
 */
export function clampView(view: View, image: Size, frame: Frame): View {
  const axis = (start: number, length: number, frameStart: number, frameLength: number) => length <= frameLength
    ? frameStart + (frameLength - length) / 2
    : Math.min(frameStart, Math.max(frameStart + frameLength - length, start));
  return {
    scale: view.scale,
    x: axis(view.x, image.width * view.scale, frame.left, frame.width),
    y: axis(view.y, image.height * view.scale, frame.top, frame.height),
  };
}

/** The whole image, centred in the frame. */
export function fitView(image: ImageSize, frame: Frame): View {
  return clampView({ scale: fitScale(image, frame), x: 0, y: 0 }, image, frame);
}

/** Zooms to `scale` (within zoomLimits) keeping the image point under `at` in place, then clamps. */
export function zoomView(view: View, scale: number, at: Point, image: ImageSize, frame: Frame): View {
  const { min, max } = zoomLimits(image, frame);
  const next = Math.min(max, Math.max(min, scale));
  if (next === min) return fitView(image, frame);
  const ratio = next / view.scale;
  return clampView({ scale: next, x: at.x - (at.x - view.x) * ratio, y: at.y - (at.y - view.y) * ratio }, image, frame);
}

/** Whether the image is shown larger than its fit (a drag pans it, a double click goes back). */
export function isZoomed(view: View, image: ImageSize, frame: Frame): boolean {
  return view.scale > zoomLimits(image, frame).min * 1.001;
}

/**
 * A double click or tap: from the fit to twice the fit, or to the image's own pixels when those are larger, around `at`;
 * from any zoom back to the fit.
 */
export function toggleView(view: View, at: Point, image: ImageSize, frame: Frame): View {
  if (isZoomed(view, image, frame)) return fitView(image, frame);
  const { min } = zoomLimits(image, frame);
  return zoomView(view, Math.max(1, min * 2), at, image, frame);
}

/**
 * A wheel turn: away zooms in, back out, around the pointer. A trackpad pinch reaches the page as a wheel with ctrlKey
 * and small deltas, so it zooms faster per pixel. Lines count 16 px, pages the frame's height; one event at most halves
 * or doubles.
 */
export function wheelView(view: View, wheel: { deltaY: number; deltaMode: number; ctrlKey: boolean }, at: Point, image: ImageSize,
  frame: Frame): View {
  const pixels = wheel.deltaY * (wheel.deltaMode === 1 ? 16 : wheel.deltaMode === 2 ? frame.height : 1);
  const factor = Math.min(2, Math.max(0.5, Math.exp(-pixels * (wheel.ctrlKey ? 0.01 : 0.0015))));
  return zoomView(view, view.scale * factor, at, image, frame);
}

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const midpoint = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

/**
 * Two fingers from `from` to `to`: the image scales by the change of their spread around their first midpoint and
 * follows the midpoint's move, from the view at the gesture's start.
 */
export function pinchView(start: View, from: readonly [Point, Point], to: readonly [Point, Point], image: ImageSize,
  frame: Frame): View {
  const before = distance(...from);
  if (before < 1) return start;
  const { min, max } = zoomLimits(image, frame);
  const scale = Math.min(max, Math.max(min, start.scale * distance(...to) / before));
  const [a, b] = [midpoint(...from), midpoint(...to)];
  const ratio = scale / start.scale;
  return clampView({ scale, x: b.x - (a.x - start.x) * ratio, y: b.y - (a.y - start.y) * ratio }, image, frame);
}

/** A tap within 300 ms and 30 px of the one before is a double tap. */
export function isDoubleTap(previous: { time: number; point: Point } | undefined, time: number, point: Point): boolean {
  return Boolean(previous && time - previous.time <= 300 && distance(previous.point, point) <= 30);
}

/**
 * A download's file name: the attachment's own name (its last path segment, control characters dropped) with the
 * extension its type needs, else 图片.<extension>.
 */
export function imageFileName(name: string | undefined, mime: string | undefined): string {
  const known = isMime(mime) ? extensions[mime] : undefined;
  const base = (name ?? '').replace(/[\u0000-\u001f\u007f]/g, '').split(/[\\/]/).at(-1)!.trim();
  const fallback = known ? `图片.${known[0]}` : '图片';
  if (!base || base === '.' || base === '..') return fallback;
  if (!known) return base;
  const extension = /\.([^.]+)$/.exec(base)?.[1].toLowerCase();
  return extension && known.includes(extension) ? base : `${base}.${known[0]}`;
}

/** A data URL of one of the four image types the host takes (workstation/service/images.ts), in base64. */
export function dataImage(src: string): { mime: ImageMime; base64: string } | undefined {
  const match = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]*={0,2})$/.exec(src);
  return match && isMime(match[1]) ? { mime: match[1], base64: match[2] } : undefined;
}

/** The image type a file name says, by its extension. */
export function imageMimeFor(path: string): ImageMime | undefined {
  const extension = /\.([^./]+)$/.exec(path)?.[1].toLowerCase();
  return (Object.keys(extensions) as ImageMime[]).find(mime => extension && extensions[mime].includes(extension));
}

/**
 * Which `![](url)` of a reply the page shows: a data image as it is, or a picture under the session's working directory
 * by its relative path (read through the host's file route). Web addresses, absolute paths, `..` and other files stay
 * the 「[图片]」 placeholder: the page loads no image from anywhere else (index.html's img-src).
 */
export type MarkdownImage = { kind: 'data'; src: string; mime: ImageMime } | { kind: 'file'; path: string; mime: ImageMime };

export function markdownImage(url: string): MarkdownImage | undefined {
  const data = dataImage(url);
  if (data) return { kind: 'data', src: url, mime: data.mime };
  if (!url || /^[a-z][a-z\d+.-]*:/i.test(url) || /^[/~]/.test(url) || /[\\?#]/.test(url)) return;
  let decoded: string;
  try { decoded = decodeURIComponent(url); } catch { return; }
  if (/[\u0000-\u001f\u007f\\]/.test(decoded)) return;
  const segments = decoded.split('/').filter(segment => segment !== '' && segment !== '.');
  if (!segments.length || segments.includes('..')) return;
  const path = segments.join('/');
  const mime = imageMimeFor(path);
  return mime ? { kind: 'file', path, mime } : undefined;
}
