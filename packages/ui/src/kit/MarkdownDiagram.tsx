import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';
import { createPictureCache, pictureKey } from './diagram-stream.ts';
import { PictureZoom } from './ImageZoom.tsx';
import { saveFile } from './save-file.ts';
import type { SvgFailure, SvgPicture } from './svg-sanitize.ts';
import { Dialog } from './ui/Dialog.tsx';
import type { VisualFailure, VisualPicture } from './visual-sanitize.ts';
import './markdown-diagram.css';

export type DiagramLanguage = 'svg' | 'mermaid' | 'visual';

export type SvgReady = { kind: 'svg'; mount: (host: HTMLElement) => void; title?: string; file: () => string };
export type VisualReady = { kind: 'visual'; mount: (host: HTMLElement) => void };
export type PictureError = { failure: string; detail?: string };
export type Picture = SvgReady | VisualReady | PictureError;

const loadSanitizer = () => import('./svg-sanitize.ts');
const loadVisualSanitizer = () => import('./visual-sanitize.ts');
const loadMermaid = () => import('./mermaid-render.ts');

const svgFailures: Record<SvgFailure, string> = {
  oversized: 'SVG 超过 200 KB，显示源码。',
  invalid: 'SVG 无法解析，显示源码。',
  empty: 'SVG 净化后没有可显示的内容，显示源码。',
};

const visualFailures: Record<VisualFailure, string> = {
  oversized: '图表超过 200 KB，显示源码。',
  empty: '图表净化后没有可显示的内容，显示源码。',
};

function oneLine(error: unknown) {
  const text = error instanceof Error ? error.message : String(error);
  const lines = text.split('\n').map(line => line.trim()).filter(Boolean);
  const line = lines.length > 1 && lines[0].endsWith(':') ? `${lines[0]} ${lines.at(-1)}` : lines[0] ?? '未知错误';
  return { line: line.length > 200 ? `${line.slice(0, 199)}…` : line, detail: text };
}

function readySvg(sanitizer: typeof import('./svg-sanitize.ts'), picture: SvgPicture): SvgReady {
  return { kind: 'svg', mount: host => sanitizer.mountSvg(host, picture), title: picture.title, file: () => sanitizer.svgFile(picture) };
}

function readyVisual(sanitizer: typeof import('./visual-sanitize.ts'), picture: VisualPicture): VisualReady {
  return { kind: 'visual', mount: host => sanitizer.mountVisual(host, picture) };
}

async function svgPicture(code: string): Promise<SvgReady | PictureError> {
  try {
    const sanitizer = await loadSanitizer();
    const picture = sanitizer.sanitizeSvg(code, { xml: true });
    return typeof picture === 'string' ? { failure: svgFailures[picture] } : readySvg(sanitizer, picture);
  } catch (error) {
    const { line, detail } = oneLine(error);
    return { failure: `SVG 渲染失败：${line}`, detail };
  }
}

async function visualPicture(code: string): Promise<VisualReady | PictureError> {
  try {
    const sanitizer = await loadVisualSanitizer();
    const picture = sanitizer.sanitizeVisual(code);
    return typeof picture === 'string' ? { failure: visualFailures[picture] } : readyVisual(sanitizer, picture);
  } catch (error) {
    const { line, detail } = oneLine(error);
    return { failure: `图表渲染失败：${line}`, detail };
  }
}

async function mermaidPicture(code: string, dark: boolean, width: number | undefined): Promise<SvgReady | PictureError> {
  try {
    const [{ renderMermaid }, sanitizer] = await Promise.all([loadMermaid(), loadSanitizer()]);
    const picture = sanitizer.sanitizeSvg(await renderMermaid(code, dark, width), { xml: false });
    if (typeof picture === 'string') throw new Error(svgFailures[picture]);
    return readySvg(sanitizer, picture);
  } catch (error) {
    const { line, detail } = oneLine(error);
    return { failure: `mermaid 渲染失败：${line}`, detail };
  }
}

const pictureCache = createPictureCache<Picture>();

const readDark = (element: Element) => getComputedStyle(element).colorScheme.split(' ').includes('dark');

function useDarkScope(ref: RefObject<HTMLElement | null>, wanted: boolean) {
  const [dark, setDark] = useState<boolean | undefined>(() => wanted ? readDark(document.documentElement) : undefined);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!wanted || !element) return;
    const read = () => setDark(readDark(element));
    read();
    const observer = new MutationObserver(read);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'], subtree: true });
    return () => observer.disconnect();
  }, [ref, wanted]);
  return wanted ? dark : undefined;
}

function contentWidth(frame: HTMLElement | null) {
  if (!frame) return undefined;
  const style = getComputedStyle(frame);
  return frame.clientWidth - parseFloat(style.paddingInlineStart) - parseFloat(style.paddingInlineEnd);
}

function makePicture(code: string, language: DiagramLanguage, theme: boolean, width: number | undefined): Promise<Picture> {
  if (language === 'svg') return svgPicture(code);
  if (language === 'visual') return visualPicture(code);
  return mermaidPicture(code, theme, width);
}

function usePicture(code: string, language: DiagramLanguage, dark: boolean | undefined, frame?: RefObject<HTMLElement | null>) {
  const theme = language === 'mermaid' ? dark : false;
  const key = theme === undefined ? undefined : pictureKey(language, theme, code);
  const cached = key ? pictureCache.get(key) : undefined;
  const [made, setMade] = useState<{ key: string; picture: Picture }>();
  useEffect(() => {
    if (!key || theme === undefined || pictureCache.get(key)) return;
    let live = true;
    const making = makePicture(code, language, theme, contentWidth(frame?.current ?? null));
    void making.then(picture => {
      pictureCache.set(key, picture);
      if (live) setMade({ key, picture });
    });
    return () => { live = false; };
  }, [code, language, theme, key, frame]);
  return cached ?? (made && made.key === key ? made.picture : undefined);
}

export const useSvgPicture = (code: string) => usePicture(code, 'svg', false) as SvgReady | PictureError | undefined;

/** In a shadow root of its own, so the picture's rules and ids cannot reach the page. */
export function PictureView({ picture, label }: { picture: SvgReady; label: string }) {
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

function VisualHost({ picture, className }: { picture: VisualReady; className: string }) {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (host.current) picture.mount(host.current);
  }, [picture]);
  return <div ref={host} className={className} />;
}

function VisualView({ picture, onSource }: { picture: VisualReady; onSource: () => void }) {
  const [open, setOpen] = useState(false);
  return <div className="visual-picture">
    <VisualHost picture={picture} className="visual-picture-host" />
    <div className="visual-picture-actions" role="group" aria-label="图表操作">
      <button type="button" className="visual-picture-action" title="放大查看" onClick={() => setOpen(true)}>放大</button>
      <button type="button" className="visual-picture-action" title="显示图表源码" onClick={onSource}>源代码</button>
    </div>
    {open && createPortal(
      <Dialog title="放大查看" className="visual-zoom-dialog" onClose={() => setOpen(false)}>
        <VisualHost picture={picture} className="visual-zoom-host" />
      </Dialog>,
      document.body,
    )}
  </div>;
}

export function PictureFailure({ picture, className }: { picture: PictureError; className: string }) {
  return <p className={className} role="status" title={picture.detail}>{picture.failure}</p>;
}

export type SourceCard = (parts: { actions?: ReactNode; note?: ReactNode }) => ReactNode;

const files: Record<'svg' | 'mermaid', string> = { svg: 'image.svg', mermaid: 'mermaid-diagram.svg' };
const toggleTitles: Record<DiagramLanguage, { source: string; picture: string }> = {
  svg: { source: '显示 SVG 源码', picture: '预览 SVG 图片' },
  mermaid: { source: '显示 Mermaid 源码', picture: '预览 Mermaid 图表' },
  visual: { source: '显示图表源码', picture: '预览图表' },
};

async function saveSvg(markup: string, name: string): Promise<string | undefined> {
  const saved = await saveFile({ bytes: new Blob([markup], { type: 'image/svg+xml;charset=utf-8' }) }, name, 'image/svg+xml');
  return saved.ok || saved.code === 'cancelled' ? undefined : saved.message;
}

function PreviewToggle({ language, picture, onToggle }: {
  language: DiagramLanguage; picture: boolean; onToggle: () => void;
}) {
  const titles = toggleTitles[language];
  return <button type="button" className="session-code-action" data-active={picture || undefined}
    title={picture ? titles.source : titles.picture} onClick={onToggle}>
    {picture ? '源代码' : '预览'}</button>;
}

export function MarkdownDiagram({ code, language, pending = false, source }: {
  code: string; language: DiagramLanguage; pending?: boolean; source: SourceCard;
}) {
  if (!pending) return <DiagramCard code={code} language={language} source={source} />;
  return <div className="session-diagram" data-language={language} data-pending>
    <p className="session-diagram-pending" role="status">正在画图…</p>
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
  else if (language === 'visual') {
    card = picture && picture.kind === 'visual'
      ? <VisualView picture={picture} onSource={() => setShowSource(true)} />
      : <p className="session-diagram-pending" role="status">正在画图…</p>;
  } else {
    const svgReady = picture && picture.kind === 'svg' ? picture : undefined;
    card = <div className="session-code">
      <div className="session-code-head">
        <span className="session-code-language">{language}</span>
        <span className="session-code-actions">
          {svgReady && <button type="button" className="session-code-action" title="下载文件 (SVG)" aria-label="下载文件 (SVG)"
            onClick={() => { setSaveFailure(''); void saveSvg(svgReady.file(), files[language]).then(failure => setSaveFailure(failure ?? '')); }}>SVG</button>}
          {toggle}
        </span>
      </div>
      {saveFailure && <p className="session-diagram-note" role="alert">无法保存 SVG：{saveFailure}</p>}
      <div ref={frame} className="session-diagram-frame">
        {svgReady ? <PictureView picture={svgReady} label={`${name} 图`} />
          : <p className="session-diagram-pending" role="status">正在渲染 {name} 图…</p>}
      </div>
    </div>;
  }
  return <div ref={root} className="session-diagram" data-language={language}>{card}</div>;
}
