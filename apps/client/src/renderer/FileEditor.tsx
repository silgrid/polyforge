import { useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, Ref } from 'react';
import { codeLanguageForPath, highlightLimits, useLiveHighlight, withinHighlightLimits } from './code-highlight.ts';
import { indentSelection, indentUnit } from './file-edit.ts';
import { scrollIntoContainer } from './file-ide-layout.ts';
import type { Replacement } from './file-edit.ts';
import './code-highlight.css';
import './file-edit.css';

/**
 * Applies a change through the browser's own editing (execCommand insertText), so it is one step of the textarea's
 * native undo stack and fires the input event React listens to; where the browser refuses, setRangeText and an input
 * event (that step then has no undo).
 */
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

/**
 * What a phone's edit toolbar does with the editor (FileView.tsx): each puts the focus back in the text first (a tool
 * that keeps the soft keyboard up never took it), then acts as its key would — 撤销 Ctrl+Z, 重做 Shift+Ctrl+Z, 减少缩进
 * Shift+Tab — and 缩进 indents the caret's whole line (Tab would put the indentation at the caret).
 */
export type FileEditorHandle = { focus(): void; undo(): void; redo(): void; indent(outdent: boolean): void };

/**
 * The files panel's text editor (owner 12-04, 「像 VS Code 那样」「能编辑」): a transparent textarea over the highlighted
 * text in the same metrics (pi-web FileEditorOverlay), so caret and selection sit on the highlighted glyphs, beside a
 * line-number gutter. Lines do not wrap; the file view's body scrolls both ways and the textarea is as large as the
 * text, so it never scrolls by itself. Undo and redo are the browser's own (Ctrl/⌘+Z, Shift+Ctrl/⌘+Z, Ctrl+Y). Tab and
 * Shift+Tab indent by the file's own step (indentUnit); Enter keeps the line's indentation; Esc then Tab leaves the
 * editor (and a second Esc reaches the panel). Saving is the file view's (Ctrl/⌘+S, 「保存」). A `target` line
 * (「在文件浏览器里打开」) is marked as the read-only view marks it — a band behind the text, its number bold — and
 * scrolled to once per request.
 */
export function FileEditor({ path, value, onChange, target, handle }: {
  path: string; value: string; onChange: (text: string) => void; target?: { line: number; serial: number };
  /** The phone toolbar's way in (FileEditorHandle). */
  handle?: Ref<FileEditorHandle>;
}) {
  const language = codeLanguageForPath(path);
  const highlight = Boolean(language) && withinHighlightLimits(value);
  const nodes = useLiveHighlight(value, highlight ? language : undefined);
  const lines = useMemo(() => value.split('\n').length, [value]);
  // The file's step as it opened: what Tab itself inserts never changes it.
  const [unit] = useState(() => indentUnit(value, path));
  const escaped = useRef(false);
  const hint = useId();
  const name = path.split('/').pop() ?? path;
  const mark = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (target && mark.current) scrollIntoContainer(mark.current, '.file-view-body');
  }, [target?.serial]);
  // The browser brings the focused field and the caret into view as though the body's left edge were free, and the
  // sticky numbers cover it: the body's scroll padding is their width, kept as it changes (digits, text size). Without it
  // a phone's focus scrolled the first columns under the numbers, and Home on a line scrolled sideways put its start there.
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
  const input = useRef<HTMLTextAreaElement>(null);
  useImperativeHandle(handle, () => {
    const focused = () => {
      input.current?.focus({ preventScroll: true });
      return input.current;
    };
    return {
      focus: focused,
      undo: () => { if (focused()) document.execCommand('undo'); },
      redo: () => { if (focused()) document.execCommand('redo'); },
      indent(outdent) {
        const textarea = focused();
        if (!textarea) return;
        const change = indentSelection(textarea.value, textarea.selectionStart, textarea.selectionEnd, unit, outdent, true);
        if (change) replace(textarea, change);
      },
    };
  }, [unit]);

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    const textarea = event.currentTarget;
    // A modifier on its own (Shift for Shift+Tab) keeps an armed Esc.
    if (['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) return;
    const leaving = escaped.current;
    escaped.current = false;
    if (event.nativeEvent.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === 'Escape') {
      // The first Esc arms 「Tab leaves」 and stays here; the next one is the panel's (App closes it).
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
        {/* A last empty line shows as one: the textarea has a line after a final LF, a pre does not. */}
        <pre className="file-code-body code-highlight file-editor-layer" aria-hidden="true" data-language={language}
          data-highlighted={nodes ? 'true' : undefined}>
          {line && <span ref={mark} className="file-code-line-mark" aria-hidden="true" style={{ '--line': line - 1 } as CSSProperties} />}
          <code>{nodes ?? value}{'\n'}</code></pre>
        <textarea ref={input} className="file-editor-input" value={value} onChange={event => onChange(event.target.value)} onKeyDown={onKeyDown}
          aria-label={`编辑 ${name}`} aria-describedby={hint} wrap="off" spellCheck={false} autoComplete="off" autoCorrect="off"
          autoCapitalize="off" rows={1} cols={1} />
      </div>
    </div>
    <p id={hint} className="shell-visually-hidden">Tab 缩进，Shift+Tab 减少缩进；先按 Esc 再按 Tab 离开编辑区。Ctrl+S 或 ⌘S 保存。</p>
  </>;
}
