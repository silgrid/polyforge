// ```svg and ```mermaid fences as pictures (SafeSessionMarkdown: sessions, memories, Markdown files) and .svg files
// (FileView). The sanitiser (svg-sanitize.ts, DOMPurify) and mermaid (mermaid-render.ts) load on first use.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { PictureZoom } from './ImageZoom.tsx';
import { saveFile } from './save-file.ts';
import type { SvgFailure, SvgPicture } from './svg-sanitize.ts';
import './markdown-diagram.css';

export type DiagramLanguage = 'svg' | 'mermaid';

/**
 * A picture ready to mount and to save as an SVG file, or why there is none (one line, with the full message when there
 * is more).
 */
export type Picture =
  | { mount: (host: HTMLElement) => void; title?: string; file: () => string }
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
  return { mount: host => sanitizer.mountSvg(host, picture), title: picture.title, file: () => sanitizer.svgFile(picture) };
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
 * A click (or Enter) on the picture zooms it (ImageZoom.tsx), mounted again from the same sanitised picture.
 */
export function PictureView({ picture, label }: { picture: Extract<Picture, { mount: unknown }>; label: string }) {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (host.current) picture.mount(host.current);
  }, [picture]);
  const name = picture.title || label;
  return <div className="svg-picture">
    <PictureZoom picture={picture} label={name} className="svg-picture-zoom">
      <div ref={host} className="svg-picture-host" role="img" aria-label={name} />
    </PictureZoom>
  </div>;
}

/** A failure's one line, the full message on hover. */
export function PictureFailure({ picture, className }: { picture: Extract<Picture, { failure: unknown }>; className: string }) {
  return <p className={className} role="status" title={picture.detail}>{picture.failure}</p>;
}

/** The fence's code card (SafeSessionMarkdown's CodeBlock): `actions` in its head before 复制, `note` over its code. */
export type SourceCard = (parts: { actions?: ReactNode; note?: ReactNode }) => ReactNode;

// pi-web's names for a saved picture (components/SvgBlock.tsx, MermaidBlock.tsx downloadMermaidSvg) and its words.
const files: Record<DiagramLanguage, string> = { svg: 'image.svg', mermaid: 'mermaid-diagram.svg' };
const toggleTitles: Record<DiagramLanguage, { source: string; picture: string }> = {
  svg: { source: '显示 SVG 源码', picture: '预览 SVG 图片' },
  mermaid: { source: '显示 Mermaid 源码', picture: '预览 Mermaid 图表' },
};

/**
 * Saves an SVG file through the page's one save (save-file.ts): the browser's downloads, the Mac app's save panel
 * (main/host-downloads.ts), a phone app's 「下载」 or share sheet. Resolves to the phone app's failure sentence, if any.
 */
async function saveSvg(markup: string, name: string): Promise<string | undefined> {
  const saved = await saveFile({ bytes: new Blob([markup], { type: 'image/svg+xml;charset=utf-8' }) }, name, 'image/svg+xml');
  return saved.ok || saved.code === 'cancelled' ? undefined : saved.message;
}

/** 源代码 while the picture shows, 预览 while the code does (pi-web's PreviewToggleButton); off while the reply streams. */
function PreviewToggle({ language, picture, streaming = false, onToggle }: {
  language: DiagramLanguage; picture: boolean; streaming?: boolean; onToggle?: () => void;
}) {
  const titles = toggleTitles[language];
  return <button type="button" className="session-code-action" data-active={picture || undefined} disabled={streaming}
    title={streaming ? '流式输出完成后可预览' : picture ? titles.source : titles.picture} onClick={onToggle}>
    {picture ? '源代码' : '预览'}</button>;
}

/**
 * A ```svg or ```mermaid fence as pi-web shows one: a card whose head has the language, then 「SVG」 (the picture as a
 * file, once there is one) and 源代码, the picture under it. 源代码 shows the fence's code card (`source`) with 预览 in
 * its head instead; a fence with no picture is that card with a one-line reason over its code. While the reply streams
 * it is the code card, 预览 off.
 */
export function MarkdownDiagram({ code, language, streaming = false, source }: {
  code: string; language: DiagramLanguage; streaming?: boolean; source: SourceCard;
}) {
  if (!streaming) return <DiagramCard code={code} language={language} source={source} />;
  return <div className="session-diagram" data-language={language}>
    {source({ actions: <PreviewToggle language={language} picture={false} streaming /> })}
  </div>;
}

function DiagramCard({ code, language, source }: { code: string; language: DiagramLanguage; source: SourceCard }) {
  const root = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const [showSource, setShowSource] = useState(false);
  const [saveFailure, setSaveFailure] = useState('');
  const picture = usePicture(code, language, useDarkScope(root, language === 'mermaid'), frame);
  const name = language === 'svg' ? 'SVG' : 'mermaid';
  const toggle = <PreviewToggle language={language} picture={!showSource} onToggle={() => setShowSource(shown => !shown)} />;
  let card: ReactNode;
  if (picture && 'failure' in picture) card = source({ note: <PictureFailure picture={picture} className="session-diagram-note" /> });
  else if (showSource) card = source({ actions: toggle });
  else {
    card = <div className="session-code">
      <div className="session-code-head">
        <span className="session-code-language">{language}</span>
        <span className="session-code-actions">
          {picture && <button type="button" className="session-code-action" title="下载文件 (SVG)" aria-label="下载文件 (SVG)"
            onClick={() => { setSaveFailure(''); void saveSvg(picture.file(), files[language]).then(failure => setSaveFailure(failure ?? '')); }}>SVG</button>}
          {toggle}
        </span>
      </div>
      {saveFailure && <p className="session-diagram-note" role="alert">无法保存 SVG：{saveFailure}</p>}
      <div ref={frame} className="session-diagram-frame">
        {picture ? <PictureView picture={picture} label={`${name} 图`} />
          : <p className="session-diagram-pending" role="status">正在渲染 {name} 图…</p>}
      </div>
    </div>;
  }
  return <div ref={root} className="session-diagram" data-language={language}>{card}</div>;
}
