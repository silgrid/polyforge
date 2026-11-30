import { Component, memo } from 'react';
import type { ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import type { Components, Options } from 'react-markdown';
import remarkGfm from 'remark-gfm';

// Match pi-web's limit for running the Markdown pipeline on large messages.
const MAX_MARKDOWN_CHARS = 100_000;
const remarkPlugins = [remarkGfm];

const urlTransform: NonNullable<Options['urlTransform']> = (url, key) => {
  // Only absolute web links. Relative paths could navigate the workstation app.
  if (key !== 'href' || !/^https?:\/\//i.test(url) || /[\s\\]/.test(url)) return undefined;
  try {
    const parsed = new URL(url);
    if (!parsed.username && !parsed.password) return parsed.href;
  } catch {
    return undefined;
  }
};

const components: Components = {
  a({ href, title, children }) {
    return href ? <a href={href} title={title} target="_blank" rel="noopener noreferrer">{children}</a> : <>{children}</>;
  },
  img({ alt }) {
    return <span>{alt ? `[图片：${alt}]` : '[图片]'}</span>;
  },
  pre({ children }) {
    return <pre tabIndex={0}>{children}</pre>;
  },
  table({ children }) {
    return (
      <div className="session-markdown-table" tabIndex={0}>
        <table>{children}</table>
      </div>
    );
  },
};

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

export const SafeSessionMarkdown = memo(function SafeSessionMarkdown({ text, streaming = false }: { text: string; streaming?: boolean }) {
  if (text.length > MAX_MARKDOWN_CHARS) return <RawMessage text={text} />;
  // Parse the full accumulated source so tables, fences and references can span deltas.
  // No rehype-raw: ReactMarkdown emits any raw HTML as escaped text.
  return <MarkdownBoundary key={streaming ? null : text} text={text}>
    <div className="session-markdown">
      <ReactMarkdown components={components} remarkPlugins={remarkPlugins} urlTransform={urlTransform}>{text}</ReactMarkdown>
    </div>
  </MarkdownBoundary>;
});
