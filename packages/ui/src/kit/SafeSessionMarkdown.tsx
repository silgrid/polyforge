import { Component, createContext, memo, useContext, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import type { Components, Options } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { Element, ElementContent } from 'hast';
import { remarkAsWritten } from './as-written.ts';
import { CopyButton } from './CopyButton.tsx';
import { FileLinkButton, FileLinkIcon, useFileLinkOpen } from './FileLinks.tsx';
import { fileLinkFromCode, fileLinkFromHref, fileLinkFromWebUrl } from './file-link.ts';
import { useHighlightedCode } from './code-highlight.ts';
import { sessionFileDownloadUrl } from './file-download.ts';
import { ImageZoom } from './ImageZoom.tsx';
import { markdownImage } from './image-zoom.ts';
import { MarkdownDiagram } from './MarkdownDiagram.tsx';
import { atPreviewOrigin, previewHref, previewTarget, remarkPreviewLinks } from './preview-link.ts';
import { usePhone } from './mobile-shell.ts';
import { OpenWebTabContext, PreviewOriginContext } from './web-tab-context.ts';
import { remarkWorkRefs } from './work-ref.ts';
import './code-highlight.css';
import './session-markdown.css';

// Match pi-web's limit for running the Markdown pipeline on large messages.
const MAX_MARKDOWN_CHARS = 100_000;
// A preview path in a reply's text is a link too (preview-link.ts).
const remarkPlugins = [remarkGfm, remarkPreviewLinks];
// 「3~5 天，7~9 天」 strikes nothing out.
const writtenPlugins: NonNullable<Options['remarkPlugins']> = [[remarkGfm, { singleTilde: false }], remarkAsWritten];

const webLink = (url: string) => /^https?:\/\//i.test(url);

const urlTransform: NonNullable<Options['urlTransform']> = (url, key) => {
  // An image's source only as markdownImage takes it: a data image, or a picture in the session's directory.
  if (key === 'src') return markdownImage(url) ? url : undefined;
  if (key !== 'href') return undefined;
  // A preview address, the dev server's own local one included, as the host's relative /preview/<port>/ path.
  const preview = previewHref(url);
  if (preview) return preview;
  // A file's path is kept for MarkdownLink, which opens it in the files panel and never navigates to it: as a link's
  // href a relative path would navigate the workstation app.
  if (!webLink(url)) return fileLinkFromHref(url) ? url : undefined;
  if (/[\s\\]/.test(url)) return undefined;
  try {
    const parsed = new URL(url);
    if (!parsed.username && !parsed.password) return parsed.href;
  } catch {
    return undefined;
  }
};

const nodeText = (node: ElementContent): string => node.type === 'text' ? node.value : node.type === 'element' ? node.children.map(nodeText).join('') : '';


/**
 * Where a text's work-item references (work-ref.ts) open on the work page: given there (a bare `#N` naming `project`'s)
 * and around the sessions (only `project#N`); the chat gives a pattern of its own (`named`). Elsewhere they stay text.
 */
export const WorkRefs = createContext<{ project?: string; named?: RegExp; open: (ref: string) => void } | undefined>(undefined);

/** A reference the work-ref plugin marked: a link-styled button that opens the work item on the work page. */
function WorkRef({ reference, children }: { reference: string; children?: ReactNode }) {
  const refs = useContext(WorkRefs);
  if (!refs) return <>{children}</>;
  return <button type="button" className="session-work-ref" title={`在工单页打开 ${reference}`} onClick={() => refs.open(reference)}>{children}</button>;
}

/** The session whose working directory a reply's relative image paths name; none outside a session's messages. */
const ImageSession = createContext<string | undefined>(undefined);
/** Inside a link the image is the link's: no zoom button within it (pi-web MarkdownBody's insideLink). */
const InsideLink = createContext(false);
/** Off where another host's words stand: a preview address in them would open this host's port. */
const Previews = createContext(true);

/**
 * A reply's `![alt](src)`: a data image, or a picture in the session's directory read through its file route, shown
 * as pi-web shows one (MessageView) and zoomed on a click (ImageZoom.tsx). Anything else — a web address, an absolute
 * path, an image that does not load — stays the 「[图片]」 placeholder.
 */
function MarkdownImage({ src, alt }: { src?: string; alt?: string }) {
  const sessionId = useContext(ImageSession);
  const insideLink = useContext(InsideLink);
  const [failed, setFailed] = useState(false);
  const image = src ? markdownImage(src) : undefined;
  const url = image?.kind === 'data' ? image.src : image && sessionId ? sessionFileDownloadUrl(sessionId, image.path) : undefined;
  if (!image || !url || failed) return <span>{alt ? `[图片：${alt}]` : '[图片]'}</span>;
  const picture = <img src={url} alt={alt ?? ''} loading="lazy" onError={() => setFailed(true)} />;
  if (insideLink) return <span className="session-markdown-image">{picture}</span>;
  const name = image.kind === 'file' ? image.path.split('/').at(-1) : alt;
  return <ImageZoom src={url} alt={alt} name={name} mime={image.mime} className="session-markdown-image">{picture}</ImageZoom>;
}

/**
 * A reply's link: a web address opens in a new tab, followed in a session's reply by an icon that opens the workspace's
 * copy when it points to a repository's source file (FileLinkIcon); a file's path (file-link.ts) opens in the files panel
 * when the reply is a session's (FileLinks.tsx), else it stays text, as any other href does.
 */
function MarkdownLink({ href, title, children }: { href?: string; title?: string; children?: ReactNode }) {
  const open = useFileLinkOpen();
  const previews = useContext(Previews);
  const inner = <InsideLink.Provider value>{children}</InsideLink.Provider>;
  if (previews && href && previewHref(href)) return <PreviewLink href={href} title={title}>{inner}</PreviewLink>;
  if (href && webLink(href)) {
    const link = <a href={href} title={title} target="_blank" rel="noopener noreferrer">{inner}</a>;
    const file = open ? fileLinkFromWebUrl(href) : undefined;
    return file && open ? <>{link}<FileLinkIcon target={file} open={open} /></> : link;
  }
  const target = href && open ? fileLinkFromHref(href) : undefined;
  return target && open ? <FileLinkButton target={target} open={open}>{inner}</FileLinkButton> : <>{children}</>;
}

/**
 * A preview address (preview-link.ts): the host's /preview/<port>/ or a static page — at its preview origin when the
 * host names one, else through the address the page uses. A plain click opens it in a 网页 tab (WebTab.tsx); with ⌘, Ctrl
 * or Shift, a middle click, and for a file no tab shows, in a page of its own. On a phone a port has no tab and keeps
 * the host's address: the Android app opens that one itself.
 */
function PreviewLink({ href, title, children }: { href: string; title?: string; children?: ReactNode }) {
  const openWebTab = useContext(OpenWebTabContext);
  const origin = useContext(PreviewOriginContext);
  const apart = usePhone() && !href.startsWith('/files/');
  const inTab = !apart && openWebTab && previewTarget(href) ? openWebTab : undefined;
  const address = previewHref(href);
  return <a href={address && atPreviewOrigin(address, apart ? undefined : origin)} title={title ?? (inTab ? '在网页标签打开预览' : '经主机打开预览')} target="_blank" rel="noopener noreferrer"
    className="session-preview-link" onClick={event => {
      if (!inTab || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      inTab(href);
    }}>{children}</a>;
}

/**
 * Inline code (a fence is CodeBlock's): a preview address opens the preview; a file's path in a session's reply opens in
 * the files panel (file-link.ts).
 */
function InlineCode({ children }: { children?: ReactNode }) {
  const open = useFileLinkOpen();
  const insideLink = useContext(InsideLink);
  const previews = useContext(Previews);
  const code = <code>{children}</code>;
  if (previews && !insideLink && typeof children === 'string' && previewHref(children)) return <PreviewLink href={children}>{code}</PreviewLink>;
  const target = open && !insideLink && typeof children === 'string' ? fileLinkFromCode(children) : undefined;
  return target && open ? <FileLinkButton target={target} open={open}>{code}</FileLinkButton> : code;
}

/**
 * A fenced block as a card: its language and 复制 over the code, coloured by the language (code-highlight.ts); plain until
 * the grammar loads, and while the reply streams. A diagram's card (MarkdownDiagram.tsx) puts `actions` in the head
 * before 复制 and `note` over the code.
 */
function CodeBlock({ code, language, highlight, actions, note }: {
  code: string; language?: string; highlight: boolean; actions?: ReactNode; note?: ReactNode;
}) {
  const nodes = useHighlightedCode(code, highlight ? language : undefined);
  return <div className="session-code">
    <div className="session-code-head">
      <span className="session-code-language">{language || '文本'}</span>
      <span className="session-code-actions">
        {actions}
        <CopyButton className="session-code-action" title="复制代码" text={code.replace(/\n$/, '')} />
      </span>
    </div>
    {note}
    <pre tabIndex={0} className="code-highlight" data-language={language}><code>{nodes ?? code}</code></pre>
  </div>;
}

function markdownComponents(highlight: boolean): Components {
  return {
    a: MarkdownLink,
    code: InlineCode,
    img({ src, alt }) {
      return <MarkdownImage src={typeof src === 'string' ? src : undefined} alt={alt} />;
    },
    pre({ node, children }) {
      const code = node?.children.find((child): child is Element => child.type === 'element' && child.tagName === 'code');
      if (!code) return <pre tabIndex={0}>{children}</pre>;
      const classes = code.properties.className;
      const language = (Array.isArray(classes) ? classes : []).map(String).find(name => name.startsWith('language-'))?.slice(9);
      const text = nodeText(code);
      // A settled reply's ```svg and ```mermaid fences are pictures; while it streams they stay code.
      const diagram = language?.toLowerCase();
      if (diagram !== 'svg' && diagram !== 'mermaid') return <CodeBlock code={text} language={language} highlight={highlight} />;
      return <MarkdownDiagram code={text} language={diagram} streaming={!highlight} source={({ actions, note }) =>
        <CodeBlock code={text} language={diagram} highlight={highlight} actions={actions} note={note} />} />;
    },
    span({ node, children }) {
      const reference = node?.properties.dataWorkRef;
      return typeof reference === 'string' ? <WorkRef reference={reference}>{children}</WorkRef> : <span>{children}</span>;
    },
    table({ children }) {
      return (
        <div className="session-markdown-table" tabIndex={0}>
          <table>{children}</table>
        </div>
      );
    },
  };
}

// A streaming reply re-renders on every delta: its code stays plain until the reply ends.
const settledComponents = markdownComponents(true);
const streamingComponents = markdownComponents(false);

function RawMessage({ text }: { text: string }) {
  return <pre className="session-markdown-raw" tabIndex={0}>{text}</pre>;
}

// Even short messages can exceed the parser's stack with deeply nested markup.
class MarkdownBoundary extends Component<{ text: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? <RawMessage text={this.props.text} /> : this.props.children;
  }
}

export const SafeSessionMarkdown = memo(function SafeSessionMarkdown({ text, streaming = false, asWritten = false, sessionId }: {
  text: string; streaming?: boolean;
  /** A chat's text or a letter's (as-written.ts), its preview addresses no links. */
  asWritten?: boolean;
  /** A session's message: its relative image paths name pictures in the session's working directory. */
  sessionId?: string;
}) {
  const refs = useContext(WorkRefs);
  const on = refs !== undefined;
  const { project, named } = refs ?? {};
  const plugins = useMemo<Options['remarkPlugins']>(() => {
    const own = asWritten ? writtenPlugins : remarkPlugins;
    return on ? [...own, [remarkWorkRefs, { project, named }]] : own;
  }, [on, project, named, asWritten]);
  if (text.length > MAX_MARKDOWN_CHARS) return <RawMessage text={text} />;
  // Parse the full accumulated source so tables, fences and references can span deltas.
  // No rehype-raw: ReactMarkdown emits any raw HTML as escaped text.
  return <MarkdownBoundary key={streaming ? null : text} text={text}>
    <ImageSession.Provider value={sessionId}><Previews.Provider value={!asWritten}>
      <div className="session-markdown">
        <ReactMarkdown components={streaming ? streamingComponents : settledComponents} remarkPlugins={plugins}
          urlTransform={urlTransform}>{text}</ReactMarkdown>
      </div>
    </Previews.Provider></ImageSession.Provider>
  </MarkdownBoundary>;
});
