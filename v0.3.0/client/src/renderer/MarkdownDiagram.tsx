// ```svg and ```mermaid fences as pictures (SafeSessionMarkdown: sessions, memories, Markdown files) and .svg files
// (FileView). The sanitiser (svg-sanitize.ts, DOMPurify) and mermaid (mermaid-render.ts) load on first use.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import type { SvgFailure, SvgPicture } from './svg-sanitize.ts';
import './markdown-diagram.css';

export type DiagramLanguage = 'svg' | 'mermaid';

/** A picture ready to mount, or why there is none (one line, with the full message when there is more). */
export type Picture =
  | { mount: (host: HTMLElement) => void; title?: string }
  | { failure: string; detail?: string };

const loadSanitizer = () => import('./svg-sanitize.ts');
const loadMermaid = () => import('./mermaid-render.ts');

const svgFailures: Record<SvgFailure, string> = {
  oversized: 'SVG 超过 200 KB，显示源码。',
  invalid: 'SVG 无法解析，显示源码。',
  empty: 'SVG 净化后没有可显示的内容，显示源码。',
};

/** An error as one line: its first, joined with its last when the first only introduces the rest (mermaid's parse errors). */
function oneLine(error: unknown) {
  const text = error instanceof Error ? error.message : String(error);
  const lines = text.split('\n').map(line => line.trim()).filter(Boolean);
  const line = lines.length > 1 && lines[0].endsWith(':') ? `${lines[0]} ${lines.at(-1)}` : lines[0] ?? '未知错误';
  return { line: line.length > 200 ? `${line.slice(0, 199)}…` : line, detail: text };
}

function ready(sanitizer: typeof import('./svg-sanitize.ts'), picture: SvgPicture): Picture {
  return { mount: host => sanitizer.mountSvg(host, picture), title: picture.title };
}

async function svgPicture(code: string): Promise<Picture> {
  try {
    const sanitizer = await loadSanitizer();
    const picture = sanitizer.sanitizeSvg(code, { xml: true });
    return typeof picture === 'string' ? { failure: svgFailures[picture] } : ready(sanitizer, picture);
  } catch (error) {
    const { line, detail } = oneLine(error);
    return { failure: `SVG 渲染失败：${line}`, detail };
  }
}

async function mermaidPicture(code: string, dark: boolean, width: number | undefined): Promise<Picture> {
  try {
    const [{ renderMermaid }, sanitizer] = await Promise.all([loadMermaid(), loadSanitizer()]);
    const picture = sanitizer.sanitizeSvg(await renderMermaid(code, dark, width), { xml: false });
    if (typeof picture === 'string') throw new Error(svgFailures[picture]);
    return ready(sanitizer, picture);
  } catch (error) {
    const { line, detail } = oneLine(error);
    return { failure: `mermaid 渲染失败：${line}`, detail };
  }
}

/**
 * Whether the element sits in a dark theme scope (style.css: [data-theme='dark'] sets color-scheme), following theme
 * changes; undefined until it is known, and when not `wanted`.
 */
function useDarkScope(ref: RefObject<HTMLElement | null>, wanted: boolean) {
  const [dark, setDark] = useState<boolean>();
  useLayoutEffect(() => {
    const element = ref.current;
    if (!wanted || !element) return;
    const read = () => setDark(getComputedStyle(element).colorScheme.split(' ').includes('dark'));
    read();
    const observer = new MutationObserver(read);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'], subtree: true });
    return () => observer.disconnect();
  }, [ref, wanted]);
  return wanted ? dark : undefined;
}

/** The width a picture has inside its frame now, or undefined when the frame is not shown. */
function contentWidth(frame: HTMLElement | null) {
  if (!frame) return undefined;
  const style = getComputedStyle(frame);
  return frame.clientWidth - parseFloat(style.paddingInlineStart) - parseFloat(style.paddingInlineEnd);
}

/**
 * The picture for a fence or file, undefined while it is being made. A mermaid picture is redrawn in the theme's
 * colours when the theme changes (`dark`), keeping the previous one until then; SVG takes the theme through currentColor.
 * mermaid draws the diagrams that fill their width (gantt, timeline …) as wide as the frame is when it starts.
 */
function usePicture(code: string, language: DiagramLanguage, dark: boolean | undefined, frame?: RefObject<HTMLElement | null>) {
  const [made, setMade] = useState<{ code: string; picture: Picture }>();
  const theme = language === 'mermaid' ? dark : false;
  useEffect(() => {
    if (theme === undefined) return;
    let live = true;
    const making = language === 'svg' ? svgPicture(code) : mermaidPicture(code, theme, contentWidth(frame?.current ?? null));
    void making.then(picture => {
      if (live) setMade({ code, picture });
    });
    return () => { live = false; };
  }, [code, language, theme, frame]);
  return made?.code === code ? made.picture : undefined;
}

/** An SVG file's or fence's picture (FileView); undefined while it is being made. */
export const useSvgPicture = (code: string) => usePicture(code, 'svg', false);

/**
 * A picture in a shadow root of its own (svg-sanitize.ts), the host the accessible image. The box around it scrolls
 * sideways when the picture is wider than it may shrink, and holds whatever the picture's own rules do to the host.
 */
export function PictureView({ picture, label }: { picture: Extract<Picture, { mount: unknown }>; label: string }) {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (host.current) picture.mount(host.current);
  }, [picture]);
  return <div className="svg-picture" tabIndex={0}>
    <div ref={host} className="svg-picture-host" role="img" aria-label={picture.title || label} />
  </div>;
}

/** A failure's one line, the full message on hover. */
export function PictureFailure({ picture, className }: { picture: Extract<Picture, { failure: unknown }>; className: string }) {
  return <p className={className} role="status" title={picture.detail}>{picture.failure}</p>;
}

/**
 * A settled ```svg or ```mermaid fence as a picture with 查看源码 under it. `source` is the fence's code card: shown on
 * 查看源码, and under a one-line reason when no picture can be made.
 */
export function MarkdownDiagram({ code, language, source }: { code: string; language: DiagramLanguage; source: ReactNode }) {
  const root = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const [showSource, setShowSource] = useState(false);
  const picture = usePicture(code, language, useDarkScope(root, language === 'mermaid'), frame);
  const name = language === 'svg' ? 'SVG' : 'mermaid';
  return <div ref={root} className="session-diagram" data-language={language}>
    {picture && 'failure' in picture ? <>
      <PictureFailure picture={picture} className="session-diagram-note" />
      {source}
    </> : <>
      {showSource ? source : <div ref={frame} className="session-diagram-frame">
        {picture ? <PictureView picture={picture} label={`${name} 图`} />
          : <p className="session-diagram-pending" role="status">正在渲染 {name} 图…</p>}
      </div>}
      <button type="button" className="session-diagram-toggle" onClick={() => setShowSource(shown => !shown)}>
        {showSource ? '查看图' : '查看源码'}</button>
    </>}
  </div>;
}
