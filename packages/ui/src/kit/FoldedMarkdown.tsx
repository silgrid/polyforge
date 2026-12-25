import { useLayoutEffect, useRef, useState } from 'react';
import { SafeSessionMarkdown } from './SafeSessionMarkdown.tsx';
import './folded-markdown.css';

/**
 * Text as Markdown, under the sessions' rules (SafeSessionMarkdown). A long one shows its start, as high as the page
 * around it says (`--folded-height`), and 展开全文 shows the rest.
 */
export function FoldedMarkdown({ text, className = '', lineBreaks }: { text: string; className?: string; lineBreaks?: boolean }) {
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  const root = useRef<HTMLDivElement>(null), box = useRef<HTMLDivElement>(null);
  const folding = useRef(false);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element || open) return;
    const measure = () => setLong(element.scrollHeight > element.clientHeight + 1);
    measure();
    // Folded from its end, it would leave the reader somewhere in what follows it.
    if (folding.current) root.current?.scrollIntoView({ block: 'nearest' });
    folding.current = false;
    // The clamped box keeps its height while its text grows (a diagram drawn later): watch the text too.
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (element.firstElementChild) observer.observe(element.firstElementChild);
    return () => observer.disconnect();
  }, [open, text]);
  return <div ref={root} className={`folded-markdown ${className}`} data-clamped={(!open && long) || undefined}>
    <div ref={box} className="folded-markdown-text" data-open={open || undefined}><SafeSessionMarkdown text={text} lineBreaks={lineBreaks} /></div>
    {(long || open) && <button type="button" className="shell-button folded-markdown-toggle" aria-expanded={open}
      onClick={() => { folding.current = open; setOpen(!open); }}>{open ? '收起正文' : '展开全文'}</button>}
  </div>;
}
