import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent } from 'react';
import { codeLanguageForPath, highlightLimits, useLiveHighlight, withinHighlightLimits } from '../kit/code-highlight.ts';
import { indentSelection, indentUnit } from './file-edit.ts';
import { scrollIntoContainer } from './file-ide-layout.ts';
import type { Replacement } from './file-edit.ts';
import '../kit/code-highlight.css';
import './file-edit.css';

/** execCommand keeps the edit on the native undo stack and fires React's input event; setRangeText does neither. */
function replace(textarea: HTMLTextAreaElement, change: Replacement) {
  textarea.setSelectionRange(change.from, change.to);
  const done = change.text ? document.execCommand('insertText', false, change.text)
    : change.from === change.to || document.execCommand('delete');
  if (!done) {
    textarea.setRangeText(change.text, change.from, change.to, 'end');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  }
  textarea.setSelectionRange(change.start, change.end);
}

const numbers = (from: number, to: number) => Array.from({ length: Math.max(0, to - from + 1) }, (_, index) => from + index).join('\n');

/** The textarea must share the highlighted text's metrics, or caret and selection miss the glyphs. */
export function FileEditor({ path, value, onChange, target }: {
  path: string; value: string; onChange: (text: string) => void; target?: { line: number; serial: number };
}) {
  const language = codeLanguageForPath(path);
  const highlight = Boolean(language) && withinHighlightLimits(value);
  const nodes = useLiveHighlight(value, highlight ? language : undefined);
  const lines = useMemo(() => value.split('\n').length, [value]);
  const [unit] = useState(() => indentUnit(value, path));
  const escaped = useRef(false);
  const hint = useId();
  const name = path.split('/').pop() ?? path;
  const mark = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (target && mark.current) scrollIntoContainer(mark.current, '.file-view-body');
  }, [target?.serial]);
  // The browser scrolls the caret under the sticky numbers: the scroll padding is their width.
  const gutter = useRef<HTMLPreElement>(null);
  useLayoutEffect(() => {
    const numbers = gutter.current!;
    const body = numbers.closest<HTMLElement>('.file-view-body');
    if (!body) return;
    const fit = () => { body.style.scrollPaddingInlineStart = `${Math.ceil(numbers.getBoundingClientRect().width)}px`; };
    fit();
    const resized = new ResizeObserver(fit);
    resized.observe(numbers);
    return () => {
      resized.disconnect();
      body.style.removeProperty('scroll-padding-inline-start');
    };
  }, []);
  const line = target && target.line <= lines ? target.line : undefined;

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    const textarea = event.currentTarget;
    if (['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) return;
    const leaving = escaped.current;
    escaped.current = false;
    if (event.nativeEvent.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === 'Escape') {
      if (!leaving) {
        escaped.current = true;
        event.preventDefault();
      }
      return;
    }
    const { value: text, selectionStart: start, selectionEnd: end } = textarea;
    if (event.key === 'Tab' && !leaving) {
      event.preventDefault();
      const change = indentSelection(text, start, end, unit, event.shiftKey);
      if (change) replace(textarea, change);
    } else if (event.key === 'Enter' && !event.shiftKey) {
      const indentation = /^[ \t]*/.exec(text.slice(text.lastIndexOf('\n', start - 1) + 1, start))![0];
      if (!indentation) return;
      event.preventDefault();
      const caret = start + 1 + indentation.length;
      replace(textarea, { from: start, to: end, text: `\n${indentation}`, start: caret, end: caret });
    }
  }

  return <>
    {language && !highlight && <p className="file-view-note" role="status">
      文件超过 {highlightLimits.maxLines.toLocaleString('zh-CN')} 行或 {highlightLimits.maxChars / 10_000} 万字符，未做语法高亮。</p>}
    <div className="file-code file-editor">
      <pre ref={gutter} className="file-code-gutter" aria-hidden="true">{line ? <>
        {line > 1 && `${numbers(1, line - 1)}\n`}<span data-current-line="">{line}</span>{line < lines && `\n${numbers(line + 1, lines)}`}
      </> : numbers(1, lines)}</pre>
      <div className="file-editor-surface">
        <pre className="file-code-body code-highlight file-editor-layer" aria-hidden="true" data-language={language}
          data-highlighted={nodes ? 'true' : undefined}>
          {line && <span ref={mark} className="file-code-line-mark" aria-hidden="true" style={{ '--line': line - 1 } as CSSProperties} />}
          <code>{nodes ?? value}{'\n'}</code></pre>
        <textarea className="file-editor-input" value={value} onChange={event => onChange(event.target.value)} onKeyDown={onKeyDown}
          aria-label={`编辑 ${name}`} aria-describedby={hint} wrap="off" spellCheck={false} autoComplete="off" autoCorrect="off"
          autoCapitalize="off" rows={1} cols={1} />
      </div>
    </div>
    <p id={hint} className="shell-visually-hidden">Tab 缩进，Shift+Tab 减少缩进；先按 Esc 再按 Tab 离开编辑区。Ctrl+S 或 ⌘S 保存。</p>
  </>;
}
