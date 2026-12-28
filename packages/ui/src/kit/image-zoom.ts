import type { ImageAttachment } from '@polyforge/contract';

export type ImageMime = ImageAttachment['mimeType'];
export type Size = { width: number; height: number };
export type ImageSize = Size & { vector?: boolean };
export type Point = { x: number; y: number };
export type Frame = { left: number; top: number; width: number; height: number };
export type View = { scale: number; x: number; y: number };

const extensions: Record<ImageMime, readonly string[]> = {
  'image/png': ['png'], 'image/jpeg': ['jpg', 'jpeg'], 'image/gif': ['gif'], 'image/webp': ['webp'],
};
const isMime = (value: unknown): value is ImageMime => typeof value === 'string' && Object.hasOwn(extensions, value);

function fitScale(image: ImageSize, frame: Size): number {
  if (!(image.width > 0 && image.height > 0 && frame.width > 0 && frame.height > 0)) return 1;
  const fit = Math.min(frame.width / image.width, frame.height / image.height);
  return image.vector ? fit : Math.min(1, fit);
}

export function zoomLimits(image: ImageSize, frame: Size) {
  const min = fitScale(image, frame);
  return { min, max: Math.max(4, min * 8) };
}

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

export function fitView(image: ImageSize, frame: Frame): View {
  return clampView({ scale: fitScale(image, frame), x: 0, y: 0 }, image, frame);
}

export function zoomView(view: View, scale: number, at: Point, image: ImageSize, frame: Frame): View {
  const { min, max } = zoomLimits(image, frame);
  const next = Math.min(max, Math.max(min, scale));
  if (next === min) return fitView(image, frame);
  const ratio = next / view.scale;
  return clampView({ scale: next, x: at.x - (at.x - view.x) * ratio, y: at.y - (at.y - view.y) * ratio }, image, frame);
}

export function isZoomed(view: View, image: ImageSize, frame: Frame): boolean {
  return view.scale > zoomLimits(image, frame).min * 1.001;
}

export function toggleView(view: View, at: Point, image: ImageSize, frame: Frame): View {
  if (isZoomed(view, image, frame)) return fitView(image, frame);
  const { min } = zoomLimits(image, frame);
  return zoomView(view, Math.max(1, min * 2), at, image, frame);
}

/** A trackpad pinch arrives as a wheel with ctrlKey and small deltas; deltaMode 1 counts lines, 2 pages. */
export function wheelView(view: View, wheel: { deltaY: number; deltaMode: number; ctrlKey: boolean }, at: Point, image: ImageSize,
  frame: Frame): View {
  const pixels = wheel.deltaY * (wheel.deltaMode === 1 ? 16 : wheel.deltaMode === 2 ? frame.height : 1);
  const factor = Math.min(2, Math.max(0.5, Math.exp(-pixels * (wheel.ctrlKey ? 0.01 : 0.0015))));
  return zoomView(view, view.scale * factor, at, image, frame);
}

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const midpoint = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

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

export function isDoubleTap(previous: { time: number; point: Point } | undefined, time: number, point: Point): boolean {
  return Boolean(previous && time - previous.time <= 300 && distance(previous.point, point) <= 30);
}

export function imageFileName(name: string | undefined, mime: string | undefined): string {
  const known = isMime(mime) ? extensions[mime] : undefined;
  const base = (name ?? '').replace(/[\u0000-\u001f\u007f]/g, '').split(/[\\/]/).at(-1)!.trim();
  const fallback = known ? `图片.${known[0]}` : '图片';
  if (!base || base === '.' || base === '..') return fallback;
  if (!known) return base;
  const extension = /\.([^.]+)$/.exec(base)?.[1].toLowerCase();
  return extension && known.includes(extension) ? base : `${base}.${known[0]}`;
}

export function dataImage(src: string): { mime: ImageMime; base64: string } | undefined {
  const match = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]*={0,2})$/.exec(src);
  return match && isMime(match[1]) ? { mime: match[1], base64: match[2] } : undefined;
}

export function imageMimeFor(path: string): ImageMime | undefined {
  const extension = /\.([^./]+)$/.exec(path)?.[1].toLowerCase();
  return (Object.keys(extensions) as ImageMime[]).find(mime => extension && extensions[mime].includes(extension));
}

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
