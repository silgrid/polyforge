// A session image's zoom (owner 2026-12-04): a click on the image — a pending attachment, a reply's picture, an image
// file — opens it over the page, whole in the window. The wheel (a trackpad pinch too) and two fingers zoom around the
// pointer, a double click or tap switches between the fit and a closer look, a drag pans the zoomed image without
// losing it, and Esc, × or a click beside the image closes it, focus back on the image. 「打开原图」 shows the image in a
// window of its own and 「下载」 saves it under its name. The phone apps have no such window, and save through their own
// saveFile (save-file.ts): there the one action is 「保存」, shown only where the app offers saveFile.
// A ```svg or ```mermaid picture and an .svg file (MarkdownDiagram.tsx) zoom the same way as the
// sanitised SVG itself, never a bitmap of it: as wide as the window, sharp at any zoom; their card's 「SVG」 saves them.
// After pi-web's ImagePreview (pi-web/components/ImagePreview.tsx): a <dialog> shown modal, the close button focused.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent, ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';
import { errorText } from '@polyforge/contract';
import { fetchWithLogin } from './host-login.ts';
import { clampView, dataImage, fitView, imageFileName, isDoubleTap, isZoomed, pinchView, toggleView, wheelView } from './image-zoom.ts';
import type { Frame, ImageMime, ImageSize, Point, View } from './image-zoom.ts';
import { phoneShell } from './mobile-shell.ts';
import { appSavesFiles, blobLifetimeMs, saveFile } from './save-file.ts';
import './image-zoom.css';

const copy = {
  open: '放大查看', openPlain: '放大查看图片', hint: '点击放大', dialog: '图片预览', actions: '图片操作',
  original: '打开原图', originalHint: '在新窗口打开原图', download: '下载', downloadHint: '下载图片', save: '保存', saveHint: '保存图片',
  close: '关闭', closeHint: '关闭（Esc）',
  failed: '图片无法显示。', originalFailed: '无法打开原图', downloadFailed: '无法下载图片',
  offline: '无法连接主机。', notImage: '主机返回的不是图片。', refused: (status: number) => `主机未返回图片（HTTP ${status}）。`,
};
const imageTypes = new Set<string>(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** The image to zoom: its address (a data URL, or the host's own), the name a download takes, and its type when known. */
export type ZoomImage = { src: string; alt?: string; name?: string; mime?: ImageMime };
/** A vector picture to zoom: it mounts itself into a host, sanitised, as it does in the page (MarkdownDiagram.tsx). */
export type ZoomPicture = { mount: (host: HTMLElement) => void };
type Shown = { image: ZoomImage } | { picture: ZoomPicture };

/** The image's bytes as a blob of its type: decoded from its data URL, else read from the host. */
async function imageBlob(image: ZoomImage): Promise<Blob> {
  const data = dataImage(image.src);
  if (data) return new Blob([Uint8Array.from(atob(data.base64), char => char.charCodeAt(0))], { type: data.mime });
  let response: Response;
  try {
    response = await fetchWithLogin(image.src, { credentials: 'same-origin', redirect: 'error', timeoutMs: 30_000 });
  } catch {
    throw new Error(copy.offline);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(copy.refused(response.status));
  }
  const header = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  const type = image.mime ?? (header && imageTypes.has(header) ? header : undefined);
  if (!type) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(copy.notImage);
  }
  return new Blob([await response.arrayBuffer()], { type });
}

function Icon({ path }: { path: string }) {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
    aria-hidden="true"><path d={path} /></svg>;
}

/**
 * The open zoom. The stage fills the window; its padding is the frame the image fits into (under the toolbar, inside
 * the safe areas). The view moves by transform only: translate to the image's corner, then scale from it (a picture is
 * painted again at the scale, so it stays sharp).
 */
function ZoomDialog({ shown, label, trigger, onClose }: {
  shown: Shown; label: string; trigger: RefObject<HTMLElement | null>; onClose: () => void;
}) {
  const image = 'image' in shown ? shown.image : undefined;
  const picture = 'picture' in shown ? shown.picture : undefined;
  const dialog = useRef<HTMLDialogElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const pictureHost = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const [natural, setNatural] = useState<ImageSize>();
  const [frame, setFrame] = useState<Frame>();
  const [view, setView] = useState<View>();
  const [failed, setFailed] = useState(false);
  const [notice, setNotice] = useState('');
  const [panning, setPanning] = useState(false);
  // The latest of each for the wheel's own listener; whether the view is the fit, so a resize keeps it the fit.
  const latest = useRef({ natural, frame });
  latest.current = { natural, frame };
  const fitted = useRef(true);
  const pointers = useRef(new Map<number, Point>());
  const gesture = useRef<{ kind: 'pan'; start: View; from: Point } | { kind: 'pinch'; start: View; from: [Point, Point] }>(undefined);
  /** The press under way: whether it began beside the image, and whether it has moved (then it is no click). */
  const press = useRef<{ blank: boolean; moved: boolean }>(undefined);
  const lastTap = useRef<{ time: number; point: Point }>(undefined);
  const blob = useRef<Promise<Blob>>(undefined);
  // An image's only: 「打开原图」 and 「下载」 (a phone app's 「保存」) show for an image, never for a picture.
  const readBlob = () => blob.current ??= imageBlob(image!);
  const inApp = phoneShell() !== undefined;
  const actions = { original: image !== undefined && !inApp, save: image !== undefined && (!inApp || appSavesFiles()) };

  useLayoutEffect(() => {
    const element = dialog.current!;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    if (!element.open) element.showModal();
    closeButton.current?.focus({ preventScroll: true });
    return () => {
      document.body.style.overflow = overflow;
      if (element.open) element.close();
      const back = trigger.current;
      if (back?.isConnected) back.focus({ preventScroll: true });
    };
  }, [trigger]);

  useLayoutEffect(() => {
    const element = stage.current!;
    const measure = () => {
      const style = getComputedStyle(element);
      const [top, right, bottom, left] = [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft].map(parseFloat);
      setFrame(current => {
        const next = { left, top, width: Math.max(0, element.clientWidth - left - right), height: Math.max(0, element.clientHeight - top - bottom) };
        return current && Object.entries(next).every(([key, value]) => current[key as keyof Frame] === value) ? current : next;
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // A picture, once the dialog shows: mounted at its size in the page (width max-content, image-zoom.css), which is
  // then its own size.
  useLayoutEffect(() => {
    const host = pictureHost.current;
    if (!picture || !host) return;
    picture.mount(host);
    const { width, height } = host.getBoundingClientRect();
    if (width > 0 && height > 0) setNatural({ width, height, vector: true });
    else setFailed(true);
  }, []);

  // A new frame (the window resized, the phone turned) or the image's size once loaded: the fit again, else the same
  // zoom kept in sight.
  useLayoutEffect(() => {
    if (!natural || !frame) return;
    setView(current => !current || fitted.current ? fitView(natural, frame) : clampView(current, natural, frame));
  }, [natural, frame]);
  useLayoutEffect(() => {
    if (view && natural && frame) fitted.current = !isZoomed(view, natural, frame);
  }, [view, natural, frame]);

  useEffect(() => {
    const element = stage.current!;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const { natural, frame } = latest.current;
      if (!natural || !frame) return;
      const rect = element.getBoundingClientRect();
      const at = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      setView(current => current && wheelView(current, event, at, natural, frame));
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, []);

  // The host's image is read while the zoom is open, so 「打开原图」 opens it within the click's user activation.
  useEffect(() => {
    if (image && !dataImage(image.src) && actions.original) readBlob().catch(() => undefined);
  }, []);

  const point = (event: { clientX: number; clientY: number }): Point => {
    const rect = stage.current!.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };

  function pointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const at = point(event);
    pointers.current.set(event.pointerId, at);
    event.currentTarget.setPointerCapture(event.pointerId);
    if (pointers.current.size === 1) {
      press.current = { blank: event.target === event.currentTarget, moved: false };
      gesture.current = view && { kind: 'pan', start: view, from: at };
    } else if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      gesture.current = view && { kind: 'pinch', start: view, from: [a, b] };
      if (press.current) press.current.moved = true;
    }
  }

  function pointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (!pointers.current.has(event.pointerId)) return;
    const at = point(event);
    pointers.current.set(event.pointerId, at);
    const current = gesture.current;
    if (!current || !natural || !frame) return;
    if (current.kind === 'pinch') {
      if (pointers.current.size < 2) return;
      const [a, b] = [...pointers.current.values()];
      setView(pinchView(current.start, current.from, [a, b], natural, frame));
      return;
    }
    const [dx, dy] = [at.x - current.from.x, at.y - current.from.y];
    if (press.current && !press.current.moved) {
      if (Math.hypot(dx, dy) < 4) return;
      press.current.moved = true;
      setPanning(true);
    }
    setView(clampView({ ...current.start, x: current.start.x + dx, y: current.start.y + dy }, natural, frame));
  }

  function pointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    if (!pointers.current.delete(event.pointerId)) return;
    const current = gesture.current;
    if (pointers.current.size === 1 && current?.kind === 'pinch' && view) {
      // One finger lifted: the other pans on from here.
      const [rest] = [...pointers.current.values()];
      gesture.current = { kind: 'pan', start: view, from: rest };
      return;
    }
    if (pointers.current.size) return;
    gesture.current = undefined;
    setPanning(false);
    const pressed = press.current;
    if (!pressed || pressed.moved || pressed.blank || event.type === 'pointercancel' || !natural || !frame) {
      lastTap.current = undefined;
      return;
    }
    // A click or tap on the image that did not move: the second of two in a row switches the zoom.
    const at = point(event);
    if (isDoubleTap(lastTap.current, event.timeStamp, at)) {
      lastTap.current = undefined;
      setView(current => current && toggleView(current, at, natural, frame));
    } else lastTap.current = { time: event.timeStamp, point: at };
  }

  async function openOriginal() {
    setNotice('');
    try {
      const url = URL.createObjectURL(await readBlob());
      window.open(url, '_blank', 'noopener');
      setTimeout(() => URL.revokeObjectURL(url), blobLifetimeMs);
    } catch (error) {
      blob.current = undefined;
      setNotice(`${copy.originalFailed}：${errorText(error)}`);
    }
  }

  async function download(image: ZoomImage) {
    setNotice('');
    try {
      const bytes = await readBlob();
      // A browser's <a download> inside the dialog: the page behind a modal dialog is inert.
      const saved = await saveFile({ bytes }, imageFileName(image.name ?? image.alt, bytes.type), bytes.type, { container: dialog.current! });
      if (!saved.ok && saved.code !== 'cancelled') setNotice(`${copy.downloadFailed}：${saved.message}`);
    } catch (error) {
      blob.current = undefined;
      setNotice(`${copy.downloadFailed}：${errorText(error)}`);
    }
  }

  const zoomed = Boolean(view && natural && frame && isZoomed(view, natural, frame));
  const placed = natural && view ? {
    width: natural.width, height: natural.height, transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
  } : undefined;
  return <dialog ref={dialog} className="image-zoom" aria-label={label ? `${copy.dialog}：${label}` : copy.dialog}
    // Esc, and a phone app's back (mobile-shell.ts closeDialog), cancel; the zoom closes itself.
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClose={onClose}
    // The zoom is the page's top layer: its keys, clicks and presses stop here (a message row's tap, the composer's keys).
    onKeyDown={event => {
      event.stopPropagation();
      if (event.key !== 'Escape') return;
      event.preventDefault();
      onClose();
    }}
    onClick={event => event.stopPropagation()} onPointerDown={event => event.stopPropagation()}>
    <div ref={stage} className="image-zoom-stage" data-zoomed={zoomed || undefined} data-panning={panning || undefined}
      onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerUp} onPointerCancel={pointerUp}
      onClick={event => { if (event.target === event.currentTarget && press.current?.blank && !press.current.moved) onClose(); }}>
      {failed ? <p className="image-zoom-notice" role="alert">{copy.failed}</p>
        : image ? <img className="image-zoom-image" src={image.src} alt={image.alt || label} draggable={false}
          data-loading={!view || undefined} style={placed}
          onLoad={event => setNatural({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
          onError={() => setFailed(true)} />
        : <div ref={pictureHost} className="image-zoom-image image-zoom-picture" role="img" aria-label={label}
          data-loading={!view || undefined} style={placed} />}
    </div>
    <div className="image-zoom-bar" role="toolbar" aria-label={copy.actions}>
      {image && actions.original && <button type="button" className="image-zoom-action" title={copy.originalHint}
        onClick={() => void openOriginal()}><Icon path="M14 4h6v6m0-6-9 9m7 1v6H4V6h6" />{copy.original}</button>}
      {image && actions.save && <button type="button" className="image-zoom-action" title={inApp ? copy.saveHint : copy.downloadHint}
        onClick={() => void download(image)}><Icon path="M12 4v11m-5-5 5 5 5-5M5 20h14" />{inApp ? copy.save : copy.download}</button>}
      <button ref={closeButton} type="button" className="image-zoom-action image-zoom-close" aria-label={copy.close} title={copy.closeHint}
        onClick={onClose}><Icon path="m6 6 12 12M18 6 6 18" /></button>
    </div>
    {notice && <p className="image-zoom-notice" role="alert">{notice}</p>}
  </dialog>;
}

/**
 * What a click (or Enter) zooms: `children` (it as the page shows it) inside a button. The zoom renders into the body,
 * so it can open from inside a paragraph or a list.
 */
function Zoom({ shown, label, className, children }: { shown: Shown; label: string; className?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return <>
    <button ref={trigger} type="button" className={className ? `image-zoom-trigger ${className}` : 'image-zoom-trigger'}
      aria-label={label ? `${copy.open}：${label}` : copy.openPlain} aria-haspopup="dialog" title={copy.hint}
      onClick={() => setOpen(true)}>{children}</button>
    {open && createPortal(<ZoomDialog shown={shown} label={label} trigger={trigger} onClose={() => setOpen(false)} />, document.body)}
  </>;
}

const imageLabel = (image: ZoomImage) => image.alt?.trim() || image.name?.trim() || '';

/** An image a click zooms: `children` is the image as the page shows it. */
export function ImageZoom({ children, className, ...image }: ZoomImage & { children: ReactNode; className?: string }) {
  return <Zoom shown={{ image }} label={imageLabel(image)} className={className}>{children}</Zoom>;
}

/** An image's zoom, open from the start, for a click this page does not see; the focus goes back to `trigger`. */
export function OpenImageZoom({ image, trigger, onClose }: {
  image: ZoomImage; trigger: RefObject<HTMLElement | null>; onClose: () => void;
}) {
  return createPortal(<ZoomDialog shown={{ image }} label={imageLabel(image)} trigger={trigger} onClose={onClose} />, document.body);
}

/** A vector picture a click zooms (MarkdownDiagram.tsx's PictureView): `children` is the picture as the page shows it. */
export function PictureZoom({ picture, label, children, className }: {
  picture: ZoomPicture; label: string; children: ReactNode; className?: string;
}) {
  return <Zoom shown={{ picture }} label={label} className={className}>{children}</Zoom>;
}
