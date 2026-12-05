import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, Ref, RefObject } from 'react';
import { errorText } from '../shared/contract.ts';
import { copyText } from './clipboard.ts';
import { codeLanguageForPath, highlightLimits, lineCount, useHighlightedCode, withinHighlightLimits } from './code-highlight.ts';
import type { CodeLanguage } from './code-highlight.ts';
import { editBase, fileEdits, isDirty, useFileEdit } from './file-edit.ts';
import { FileEditor } from './FileEditor.tsx';
import type { FileEditorHandle } from './FileEditor.tsx';
import { scrollIntoContainer } from './file-ide-layout.ts';
import { fileKind, formatJson } from './file-types.ts';
import { formatBytes } from './format.ts';
import { ImageZoom } from './ImageZoom.tsx';
import { PictureFailure, PictureView, useSvgPicture } from './MarkdownDiagram.tsx';
import { useBackLayer } from './mobile-shell.ts';
import { SafeSessionMarkdown } from './SafeSessionMarkdown.tsx';
import { RailMenu } from './SessionRows.tsx';
import { readSessionRoute, sessionRouteFailure } from './session-upload.ts';
import { Button, Dialog, toast } from './ui/index.ts';
import './code-highlight.css';
import './file-view.css';

/** The host's text preview cap (workstation/service/files.ts). */
const previewCap = '256 KB';

type Loaded =
  /** `version` and `writable`: a whole file's, for the editor (file-edit.ts editBase). */
  | { kind: 'text'; text: string; truncated: boolean; size: number; version?: string; writable?: boolean }
  | { kind: 'image'; mime: string; data: string; size: number }
  | { kind: 'binary'; size?: number }
  | { kind: 'oversized'; size?: number }
  | { kind: 'error'; message: string };

const imageMimes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const byteCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** One read of `file-preview` (text) or `file-image` (base64 bytes); a refusal the panel explains is not an error. */
async function readFile(sessionId: string, path: string, image: boolean, signal: AbortSignal): Promise<Loaded> {
  const { ok, status, body } = await readSessionRoute(sessionId, image ? 'file-image' : 'file-preview', path, signal);
  const size = byteCount(body.size) ? body.size : undefined;
  if (status === 415) return { kind: 'binary', size };
  if (status === 413) return { kind: 'oversized', size };
  if (!ok) return { kind: 'error', message: sessionRouteFailure(status, '文件') };
  if (body.path === path && size !== undefined) {
    if (image && typeof body.mime === 'string' && imageMimes.has(body.mime) && typeof body.data === 'string') {
      return { kind: 'image', mime: body.mime, data: body.data, size };
    }
    if (!image && typeof body.text === 'string' && typeof body.truncated === 'boolean') {
      return { kind: 'text', text: body.text, truncated: body.truncated, size,
        version: typeof body.version === 'string' ? body.version : undefined, writable: body.writable === true };
    }
  }
  return { kind: 'error', message: '主机返回了无效的文件数据。' };
}

/** A line to scroll to and mark (open-in-files.ts); a new `serial` scrolls to it again. */
type LineTarget = { line: number; serial: number };

/** Scrolls the file to its marked line once per request: not again on a 「刷新文件」 read. */
function useScrollToMark(mark: RefObject<HTMLElement | null>, serial: number | undefined) {
  useLayoutEffect(() => {
    if (serial !== undefined && mark.current) scrollIntoContainer(mark.current, '.file-view-body');
  }, [mark, serial]);
}

const numbers = (from: number, to: number) => Array.from({ length: Math.max(0, to - from + 1) }, (_, index) => from + index).join('\n');

/**
 * Source with line numbers, highlighted when the grammar is known and the code within highlightLimits. A target line is
 * marked by a band behind its text (lines are 18px, the highlighted nodes stay whole) and a bold number.
 */
function CodeBlock({ code, language, target }: { code: string; language?: CodeLanguage; target?: LineTarget }) {
  const highlight = Boolean(language) && withinHighlightLimits(code);
  const nodes = useHighlightedCode(code, highlight ? language : undefined);
  const lines = lineCount(code);
  const mark = useRef<HTMLSpanElement>(null);
  useScrollToMark(mark, target?.serial);
  return <>
    {language && !highlight && <p className="file-view-note" role="status">
      文件超过 {highlightLimits.maxLines.toLocaleString('zh-CN')} 行或 {highlightLimits.maxChars / 10_000} 万字符，未做语法高亮。</p>}
    <div className="file-code" tabIndex={0}>
      <pre className="file-code-gutter" aria-hidden="true">{target ? <>
        {target.line > 1 && `${numbers(1, target.line - 1)}\n`}<span data-current-line="">{target.line}</span>
        {target.line < lines && `\n${numbers(target.line + 1, lines)}`}
      </> : numbers(1, lines)}</pre>
      <pre className="file-code-body code-highlight" data-language={language} data-highlighted={nodes ? 'true' : undefined}>
        {target && <span ref={mark} className="file-code-line-mark" aria-hidden="true"
          style={{ '--line': target.line - 1 } as CSSProperties} />}
        <code>{nodes ?? code}</code></pre>
    </div>
  </>;
}

/** Where line `line` (1-based) starts and ends in `text`. */
function lineRange(text: string, line: number): [number, number] {
  let start = 0;
  for (let index = 1; index < line; index++) start = text.indexOf('\n', start) + 1;
  const end = text.indexOf('\n', start);
  return [start, end < 0 ? text.length : end];
}

/** Other text, wrapped; a target line is a <mark> across the column. */
function PlainText({ text, target }: { text: string; target?: LineTarget }) {
  const mark = useRef<HTMLElement>(null);
  useScrollToMark(mark, target?.serial);
  if (!target) return <pre className="file-view-text" tabIndex={0}>{text}</pre>;
  const [start, end] = lineRange(text, target.line);
  return <pre className="file-view-text" tabIndex={0}>
    {text.slice(0, start)}<mark ref={mark} className="file-text-line">{text.slice(start, end)}</mark>{text.slice(end)}
  </pre>;
}

function ImageView({ name, mime, data, size }: { name: string; mime: string; data: string; size: number }) {
  const [dimensions, setDimensions] = useState<string>();
  return <figure className="file-image">
    <div className="file-image-frame">
      <ImageZoom src={`data:${mime};base64,${data}`} name={name}>
        <img src={`data:${mime};base64,${data}`} alt={name}
          onLoad={event => setDimensions(`${event.currentTarget.naturalWidth}×${event.currentTarget.naturalHeight}`)} />
      </ImageZoom>
    </div>
    <figcaption>{[dimensions, formatBytes(size)].filter(Boolean).join(' · ')}</figcaption>
  </figure>;
}

/**
 * An SVG file as the session's ```svg fences show one (MarkdownDiagram.tsx): sanitised, inline, in the theme's text
 * colour; its source, under the reason, when it cannot be shown.
 */
function SvgFile({ name, text, size, language }: { name: string; text: string; size: number; language?: CodeLanguage }) {
  const picture = useSvgPicture(text);
  if (picture && 'failure' in picture) return <>
    <PictureFailure picture={picture} className="file-view-note" />
    <CodeBlock code={text} language={language} />
  </>;
  return <figure className="file-image">
    <div className="file-image-frame">{picture ? <PictureView picture={picture} label={name} />
      : <p className="file-view-note" role="status">正在渲染 SVG…</p>}</div>
    <figcaption>{formatBytes(size)}</figcaption>
  </figure>;
}

type Mode = 'preview' | 'source';

/** A phone's files page header (design client-phone-file-view): back to the tree or out of the editor, and ⋯. */
function BackIcon() {
  return <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"
    strokeLinejoin="round" aria-hidden="true"><path d="M13.5 8H2.7M6.5 4.5 3 8l3.5 3.5" /></svg>;
}

function MoreIcon() {
  return <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"
    aria-hidden="true"><path d="M3.6 8h.01M8 8h.01M12.4 8h.01" /></svg>;
}

/** A tool that keeps the soft keyboard up: pressing it leaves the focus in the text (its click still comes). */
const keepFocus = { onPointerDown: (event: { preventDefault(): void }) => event.preventDefault(),
  onMouseDown: (event: { preventDefault(): void }) => event.preventDefault() };

/**
 * `onEdit`: the text is editable — its source shows in FileEditor (`editor`: a phone toolbar's way in), a rendered
 * preview follows the edit.
 */
function TextView({ path, text, truncated, size, mode, target, onEdit, editor }: {
  path: string; text: string; truncated: boolean; size: number; mode: Mode; target?: LineTarget; onEdit?: (text: string) => void;
  editor?: Ref<FileEditorHandle>;
}) {
  const kind = fileKind(path);
  const name = path.split('/').pop() ?? path;
  // A cut-off document is shown as source: rendering half a Markdown or JSON file would mislead.
  const rendered = mode === 'preview' && !truncated;
  // Up to 256 KB of JSON: formatted once per text, not on each render (e.g. 「插入草稿」's).
  const formatted = useMemo(() => kind === 'json' && rendered ? formatJson(text) : undefined, [kind, rendered, text]);
  const language = codeLanguageForPath(path);
  if (kind === 'markdown' && rendered) return <div className="file-view-markdown"><SafeSessionMarkdown text={text} /></div>;
  if (kind === 'svg' && rendered) return <SvgFile name={name} text={text} size={size} language={language} />;
  if (kind === 'json' && rendered) {
    if (formatted === undefined) return <>
      <p className="file-view-note" role="status">JSON 无法解析，显示原文。</p>
      <CodeBlock code={text} language="json" />
    </>;
    return <CodeBlock code={formatted} language="json" />;
  }
  // A line past what shows is said, not marked.
  const lines = lineCount(text);
  const shown = target && target.line <= lines ? target : undefined;
  const note = target && !shown && <p className="file-view-note" role="status">{truncated
    ? `第 ${target.line} 行不在已显示的前 ${previewCap} 内。` : `第 ${target.line} 行超出文件范围（共 ${lines} 行）。`}</p>;
  if (onEdit) return <>{note}<FileEditor path={path} value={text} onChange={onEdit} target={shown} handle={editor} /></>;
  if (language) return <>{note}<CodeBlock code={text} language={language} target={shown} /></>;
  return <>{note}<PlainText text={text} target={shown} /></>;
}

/**
 * A file tab's content: a 28px bar (path, 预览/源码, 保存, 下载, 插入草稿) over the file rendered by its type. A new
 * `revision` reads the file again; the last read stays meanwhile. 「下载」 is the panel's (FileExplorer.tsx), as on the
 * file's row. A whole text file the host may replace is edited in place (file-edit.ts keeps the edit while the tab is
 * away; Ctrl/⌘+S or 「保存」 saves it; a file changed elsewhere offers 重新载入 or 仍然覆盖); any other says why it is
 * read-only.
 *
 * On a phone's files page (`phone`, FileExplorer.tsx; design client-phone-file-view, -file-edit) the file is read first,
 * under its own header: 返回 to the tree, its name over its path, 编辑 when it is editable, and ⋯ (the other view, 下载,
 * 插入到草稿, 复制路径). 编辑 opens the editor under one row of tools — 保存, 撤销, 重做, 缩进, 减少缩进 — that keep the
 * soft keyboard up; 完成 or back leaves it, asking first while the edit is unsaved (继续编辑 or 放弃修改).
 */
export function FileView({ sessionId, path, revision, onInsert, referenceRoot, downloading = false, onDownload, target, phone }: {
  sessionId: string; path: string; revision: number; onInsert: (reference: string) => void;
  /** 「插入草稿」 writes the absolute path below this folder (another workspace's file, FILELINK2), not `path`. */
  referenceRoot?: string;
  /** The file's download is being prepared. */
  downloading?: boolean; onDownload: () => void;
  /** A line to scroll to and mark (「在文件浏览器里打开」, open-in-files.ts). */
  target?: LineTarget;
  /**
   * A phone's files page: `back` to the tree (返回文件列表); `active` while the panel shows, a back press then stepping out
   * of the editor, then the file — but a file a link opened (`linked`) leaves the press to the panel, back to the link.
   */
  phone?: { back: () => void; active: boolean; linked?: boolean };
}) {
  const kind = fileKind(path);
  const [loaded, setLoaded] = useState<Loaded>();
  // A target line shows in the source, where the file's lines are: Markdown, JSON and SVG render otherwise.
  const [mode, setMode] = useState<Mode>(target ? 'source' : 'preview');
  useEffect(() => { if (target) setMode('source'); }, [target?.serial]);
  const [inserted, setInserted] = useState(0);
  // 重新载入 after a conflict: the edit is dropped and the file read again.
  const [reloads, setReloads] = useState(0);
  const edit = useFileEdit(sessionId, path);
  const dirty = isDirty(edit);
  useEffect(() => {
    const controller = new AbortController();
    void readFile(sessionId, path, kind === 'image', controller.signal).then(
      value => {
        if (controller.signal.aborted) return;
        // With the read, in one render: an editable file's edit starts (or an unsaved one stays); a file no longer
        // editable drops a clean edit.
        const base = value.kind === 'text' ? editBase(value) : undefined;
        if (base && !('readOnly' in base)) fileEdits.load(sessionId, path, base);
        else if (!isDirty(fileEdits.get(sessionId, path))) fileEdits.discard(sessionId, path);
        setLoaded(value);
      },
      error => { if (!controller.signal.aborted) setLoaded({ kind: 'error', message: errorText(error) }); },
    );
    return () => controller.abort();
  }, [sessionId, path, kind, revision, reloads]);

  const readOnly = !edit && loaded?.kind === 'text' ? (editBase(loaded) as { readOnly?: string | null }).readOnly : undefined;
  const switchable = (kind === 'markdown' || kind === 'json' || kind === 'svg') &&
    (edit !== undefined || (loaded?.kind === 'text' && !loaded.truncated && loaded.text !== ''));
  const labels = kind === 'json' ? ['格式化', '原文'] : ['预览', '源码'];
  const save = (overwrite = false) => void fileEdits.save(sessionId, path, { overwrite });
  const name = path.split('/').pop() ?? path;
  // Another workspace's file is its absolute path (FILELINK2's session rule), for 插入草稿 and a phone's 复制路径.
  const reference = referenceRoot === undefined ? path : `${referenceRoot.replace(/\/$/, '')}/${path}`;
  const insert = () => {
    onInsert(`@${/[\s"\\]/.test(reference) ? JSON.stringify(reference) : reference}`);
    // A phone's draft is behind the files page: the insert shows.
    if (phone) toast('已插入草稿。');
    else setInserted(count => count + 1);
  };

  // A phone: the file is read until 编辑; 完成 or back leaves the editor, asking first while the edit is unsaved. The
  // focus follows: into the text on 编辑, back to 编辑 after.
  const [editing, setEditing] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const phoneEditing = Boolean(phone && editing && edit);
  const editor = useRef<FileEditorHandle>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const moveFocus = useRef(false);
  const toggleEditor = (on: boolean) => {
    moveFocus.current = true;
    setEditing(on);
  };
  useLayoutEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    if (phoneEditing) editor.current?.focus();
    else editButton.current?.focus({ preventScroll: true });
  }, [phoneEditing]);
  const leaveEditor = () => {
    if (dirty) setDiscarding(true);
    else toggleEditor(false);
  };
  useBackLayer('panel-level', Boolean(phone?.active), () => {
    if (phoneEditing) leaveEditor();
    else if (phone?.linked) return false;
    else phone?.back();
  });
  const editState = edit?.saving ? '正在保存…' : dirty ? '有未保存的修改' : edit?.outcome?.kind === 'saved' ? '已保存' : '编辑中';
  const otherMode = mode === 'preview' ? 'source' : 'preview';
  const phoneBar = phone && <>
    <header className="file-phone-head">
      <button type="button" className="shell-button shell-icon-button" aria-label={phoneEditing ? '返回查看' : '返回文件列表'}
        title={phoneEditing ? '返回查看' : '返回文件列表'} onClick={phoneEditing ? leaveEditor : phone.back}><BackIcon /></button>
      {dirty && !phoneEditing && <span className="file-view-dirty" role="img" aria-label="未保存" title="有未保存的改动">●</span>}
      <div className="file-phone-title"><h2>{name}</h2><span title={path}>{phoneEditing ? editState : path}</span></div>
      {phoneEditing ? <button type="button" className="file-phone-action" onClick={leaveEditor}>完成</button> : <>
        {edit && <button ref={editButton} type="button" className="file-phone-action" onClick={() => toggleEditor(true)}>编辑</button>}
        <RailMenu label="更多操作" icon={MoreIcon} items={[
          ...switchable ? [{ label: `显示${labels[otherMode === 'preview' ? 0 : 1]}`, run: () => setMode(otherMode) }] : [],
          { label: '下载', run: onDownload, disabled: downloading },
          { label: '插入到草稿', run: insert },
          { label: '复制路径', run: () => void copyText(reference).then(() => toast('已复制路径。'), () => toast('无法复制路径。', { tone: 'error' })) },
        ]} />
      </>}
    </header>
    {phoneEditing && <div className="file-phone-tools" role="toolbar" aria-label="编辑工具">
      <button type="button" className="file-phone-save" disabled={!dirty || edit?.saving} aria-busy={edit?.saving || undefined}
        {...keepFocus} onClick={() => save()}>{edit?.saving ? '正在保存…' : '保存'}</button>
      {([['撤销', () => editor.current?.undo()], ['重做', () => editor.current?.redo()], ['缩进', () => editor.current?.indent(false)],
        ['减少缩进', () => editor.current?.indent(true)]] as const).map(([label, run]) =>
        <button key={label} type="button" {...keepFocus} onClick={run}>{label}</button>)}
    </div>}
  </>;
  return <div className="file-view" onKeyDown={event => {
    // Ctrl/⌘+S anywhere in the file's tab saves it (and never opens the browser's 「保存网页」).
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 's') {
      event.preventDefault();
      if (dirty) save();
    }
  }}>
    {phoneBar || <div className="file-view-bar">
      {dirty && <span className="file-view-dirty" role="img" aria-label="未保存" title="有未保存的改动">●</span>}
      <span className="file-view-path" title={path}>{path}</span>
      {switchable && <div className="file-view-modes" role="group" aria-label="显示方式">
        {(['preview', 'source'] as const).map((value, index) => <button key={value} type="button" aria-pressed={mode === value}
          onClick={() => setMode(value)}>{labels[index]}</button>)}
      </div>}
      {edit && !dirty && edit.outcome?.kind === 'saved' && <span className="file-view-saved">已保存</span>}
      {edit && <button type="button" className="file-view-save" disabled={!dirty || edit.saving} aria-busy={edit.saving || undefined}
        onClick={() => save()} title="保存（Ctrl+S / ⌘S）">{edit.saving ? '正在保存…' : '保存'}</button>}
      <button type="button" className="file-view-download" disabled={downloading} aria-busy={downloading || undefined}
        onClick={onDownload}>下载</button>
      <button type="button" className="file-view-insert" onClick={insert}>插入草稿</button>
    </div>}
    {edit?.outcome?.kind === 'changed' && <div className="file-view-conflict" role="alert">
      <span>文件已在别处改动：重新载入会丢掉这里的改动，仍然覆盖会替换别处的改动。</span>
      <span className="file-view-conflict-actions">
        <button type="button" onClick={() => {
          fileEdits.discard(sessionId, path);
          setLoaded(undefined);
          setReloads(count => count + 1);
        }}>重新载入</button>
        <button type="button" disabled={edit.saving} onClick={() => save(true)}>仍然覆盖</button>
      </span>
    </div>}
    {edit?.outcome?.kind === 'failed' && <p className="file-view-note file-view-save-failure" role="alert">{edit.outcome.message}</p>}
    <div className="file-view-body">
      {edit ? <>
        {loaded?.kind === 'error' && <p className="file-view-note" role="alert">{loaded.message}</p>}
        {edit.text === '' && (phone ? !phoneEditing : mode === 'preview' && switchable)
          ? <p className="file-view-note">{phone ? '此文件为空。' : `此文件为空，切到「${labels[1]}」编辑。`}</p>
          // A phone reads the file until 编辑; then it is the editor's source.
          : <TextView path={path} text={edit.text} truncated={false} mode={phoneEditing ? 'source' : mode} target={target}
            onEdit={!phone || phoneEditing ? text => fileEdits.edit(sessionId, path, text) : undefined} editor={editor}
            size={kind === 'svg' ? new TextEncoder().encode(edit.text).length : loaded?.kind === 'text' ? loaded.size : 0} />}
      </>
        : !loaded ? <p className="file-view-note" role="status">正在读取文件…</p>
        : loaded.kind === 'error' ? <p className="file-view-note" role="alert">{loaded.message}</p>
        : loaded.kind === 'binary' ? <p className="file-view-note" role="status">
          二进制文件{loaded.size !== undefined ? `（${formatBytes(loaded.size)}）` : ''}，不预览。</p>
        : loaded.kind === 'oversized' ? <p className="file-view-note" role="status">
          图片过大{loaded.size !== undefined ? `（${formatBytes(loaded.size)}）` : ''}，未预览。</p>
        : loaded.kind === 'image' ? <ImageView name={path.split('/').pop() ?? path} mime={loaded.mime} data={loaded.data} size={loaded.size} />
        : loaded.text === '' ? <p className="file-view-note">此文件为空。</p>
        : <>
          {loaded.truncated && <p className="file-view-note" role="status">已显示前 {previewCap}，共 {formatBytes(loaded.size)}。</p>}
          {readOnly && <p className="file-view-note file-view-readonly" role="status">{readOnly}</p>}
          <TextView path={path} text={loaded.text} truncated={loaded.truncated} size={loaded.size} mode={mode} target={target} />
        </>}
    </div>
    <span className="shell-visually-hidden" role="status">{inserted > 0 && <span key={inserted}>已插入草稿。</span>}
      {edit?.outcome?.kind === 'saved' && !dirty && <span>已保存。</span>}</span>
    {discarding && edit && <Dialog size="small" className="file-discard-dialog" title="放弃未保存的修改？" onClose={() => setDiscarding(false)}
      footer={<>
        <Button autoFocus onClick={() => setDiscarding(false)}>继续编辑</Button>
        <Button kind="danger" disabled={edit.saving} onClick={() => {
          fileEdits.edit(sessionId, path, edit.base.text);
          setDiscarding(false);
          toggleEditor(false);
        }}>放弃修改</Button>
      </>}>
      <p className="desktop-dialog-message">{name} 的修改还没有保存，放弃后这些修改会丢失。</p>
    </Dialog>}
  </div>;
}
