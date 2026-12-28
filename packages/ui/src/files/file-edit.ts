// The open files' edits are kept in the page while a tab, the session or the panel changes, so leaving one loses
// nothing. A save is PUT file-text (packages/files/src/files.ts) with a version check.
import { useSyncExternalStore } from 'react';
import { errorText } from '@polyforge/contract';
import { fetchWithLogin } from '../kit/host-login.ts';

export type LineEnding = 'lf' | 'crlf';

/** `text` has LF line breaks (a textarea's own); `eol` is what the file had. */
export type EditBase = { text: string; version: string; eol: LineEnding };

/** The preview fields the editor reads. */
export type PreviewText = { text: string; truncated: boolean; version?: string; writable?: boolean };

/**
 * Undefined for mixed endings: a textarea turns every line break into LF, so only a file with one kind is saved back as
 * it was.
 */
export function lineEnding(text: string): LineEnding | undefined {
  if (!text.includes('\r')) return 'lf';
  return /\r(?!\n)|(?<!\r)\n/.test(text) ? undefined : 'crlf';
}

export function fileText(text: string, eol: LineEnding): string {
  return eol === 'crlf' ? text.replaceAll('\n', '\r\n') : text;
}

/** `readOnly`: the reason the panel shows; null when the host offers no edit at all (a reply without a version). */
export function editBase(preview: PreviewText): EditBase | { readOnly: string | null } {
  if (preview.truncated) return { readOnly: '超过 256 KB 的文件只读。' };
  if (!preview.version) return { readOnly: null };
  if (!preview.writable) return { readOnly: '主机不能改写此文件（无写入权限、有其他硬链接或会话只读），只读。' };
  const eol = lineEnding(preview.text);
  if (!eol) return { readOnly: '文件混用了 CRLF 与 LF 换行，只读。' };
  return { text: eol === 'crlf' ? preview.text.replaceAll('\r\n', '\n') : preview.text, version: preview.version, eol };
}

/** 'changed': the host's version is not the one the edit started from (412). */
export type SaveOutcome = { kind: 'saved'; version: string } | { kind: 'changed' } | { kind: 'failed'; message: string };
/** `version`: the one this save replaces, or `*` for whatever is there (「仍然覆盖」). */
export type SaveSender = (sessionId: string, path: string, text: string, version: string) => Promise<SaveOutcome>;

/** The host's own words are English, except its Chinese refusals. */
export function saveFailure(status: number, error?: string): string {
  if (status === 401) return '主机登录已失效，请重新登录后再保存。';
  if (status === 403) return '主机不能改写此文件（无写入权限、有其他硬链接，或会话目录已不可用），未保存。';
  if (status === 404) return '文件已不存在，未保存。';
  if (status === 409) return error && /\p{Script=Han}/u.test(error) ? error : '文件路径已变化，未保存。';
  if (status === 413) return '超过 256 KB，未保存。';
  if (status === 415) return '文件已不是 UTF-8 文本，或新内容含控制字符，未保存。';
  if (status >= 500) return `主机暂时无法保存（HTTP ${status}），请稍后重试。`;
  return `无法保存（HTTP ${status}）。`;
}

export const saveFileText: SaveSender = async (sessionId, path, text, version) => {
  let response: Response;
  try {
    response = await fetchWithLogin(`/api/sessions/${encodeURIComponent(sessionId)}/file-text?${new URLSearchParams({ path })}`, {
      method: 'PUT', body: text, credentials: 'same-origin', redirect: 'error', timeoutMs: 30_000,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'if-match': version === '*' ? '*' : `"${version}"` },
    });
  } catch (error) {
    return { kind: 'failed', message: `无法连接主机，未保存：${errorText(error)}` };
  }
  const body: Record<string, unknown> = await response.json().then(value => value && typeof value === 'object' ? value : {}, () => ({}));
  if (response.status === 412) return { kind: 'changed' };
  if (!response.ok) return { kind: 'failed', message: saveFailure(response.status, typeof body.error === 'string' ? body.error : undefined) };
  if (typeof body.version !== 'string' || !/^[0-9a-f]{64}$/.test(body.version)) return { kind: 'failed', message: '主机未确认保存结果，请重新载入核对。' };
  return { kind: 'saved', version: body.version };
};

/** `base` is the host's text as last read or saved. `outcome` stands until the next edit or save. */
export type FileEdit = {
  base: EditBase;
  text: string;
  saving: boolean;
  outcome?: { kind: 'saved' } | { kind: 'changed' } | { kind: 'failed'; message: string };
  /** Which load this edit grew from: a save that ends after a discard and a new load leaves the new edit alone. */
  serial: number;
};

export const isDirty = (edit: FileEdit | undefined) => Boolean(edit && edit.text !== edit.base.text);

const key = (sessionId: string, path: string) => `${sessionId}\n${path}`;
const noPaths: readonly string[] = [];

export function createFileEdits(send: SaveSender) {
  const edits = new Map<string, FileEdit>();
  const listeners = new Set<() => void>();
  let serial = 0;
  // Rebuilt on change only: useSyncExternalStore needs a stable snapshot between changes.
  let dirty = new Map<string, readonly string[]>();
  const changed = (id: string, path: string, edit: FileEdit | undefined) => {
    if (edit) edits.set(key(id, path), edit);
    else edits.delete(key(id, path));
    const next = new Map<string, string[]>();
    for (const [name, value] of edits) {
      if (!isDirty(value)) continue;
      const [session, file] = [name.slice(0, name.indexOf('\n')), name.slice(name.indexOf('\n') + 1)];
      next.set(session, [...next.get(session) ?? [], file]);
    }
    dirty = new Map([...next].map(([session, paths]) => {
      const before = dirty.get(session);
      return [session, before && before.length === paths.length && before.every((item, index) => item === paths[index]) ? before : paths];
    }));
    for (const listener of listeners) listener();
  };

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    get: (id: string, path: string): FileEdit | undefined => edits.get(key(id, path)),
    dirtyPaths: (id: string): readonly string[] => dirty.get(id) ?? noPaths,
    anyDirty: () => dirty.size > 0,
    /**
     * An edit with unsaved changes stays: its save still names the version it started from, so a change made elsewhere
     * meanwhile comes back as 'changed'.
     */
    load(id: string, path: string, base: EditBase) {
      const edit = edits.get(key(id, path));
      if (isDirty(edit) || edit?.base.version === base.version) return;
      changed(id, path, { base, text: base.text, saving: false, serial: ++serial });
    },
    edit(id: string, path: string, text: string) {
      const edit = edits.get(key(id, path));
      if (edit && edit.text !== text) changed(id, path, { ...edit, text, outcome: undefined });
    },
    discard(id: string, path: string) {
      if (edits.has(key(id, path))) changed(id, path, undefined);
    },
    /** Typing meanwhile stays: the saved text becomes the base and the rest stays unsaved. */
    async save(id: string, path: string, { overwrite = false } = {}) {
      const edit = edits.get(key(id, path));
      if (!edit || edit.saving || !isDirty(edit)) return;
      const { text } = edit;
      changed(id, path, { ...edit, saving: true, outcome: undefined });
      const outcome = await send(id, path, fileText(text, edit.base.eol), overwrite ? '*' : edit.base.version);
      const now = edits.get(key(id, path));
      // Discarded meanwhile (重新载入, a closed tab): the save's end changes nothing here.
      if (now?.serial !== edit.serial) return;
      if (outcome.kind === 'saved') {
        changed(id, path, { ...now, base: { ...now.base, text, version: outcome.version }, saving: false, outcome: { kind: 'saved' } });
      } else {
        changed(id, path, { ...now, saving: false, outcome });
      }
    },
  };
}

export type FileEdits = ReturnType<typeof createFileEdits>;

export const fileEdits = createFileEdits(saveFileText);

export function useFileEdit(id: string, path: string, edits: FileEdits = fileEdits): FileEdit | undefined {
  return useSyncExternalStore(edits.subscribe, () => edits.get(id, path), () => undefined);
}

export function useDirtyPaths(id: string | undefined, edits: FileEdits = fileEdits): readonly string[] {
  return useSyncExternalStore(edits.subscribe, () => id ? edits.dirtyPaths(id) : noPaths, () => noPaths);
}

/** A tab where the file indents with tabs (or must: Makefiles, Go), else spaces by the file's step (4 by default). */
export function indentUnit(text: string, path: string): string {
  const name = path.split('/').pop()?.toLowerCase() ?? '';
  let tabs = 0;
  let spaces = 0;
  const steps = new Map<number, number>();
  let previous = 0;
  for (const line of text.split('\n', 2_000)) {
    if (!line.trim()) continue;
    if (line.startsWith('\t')) tabs++;
    else if (line.startsWith(' ')) spaces++;
    const width = /^ */.exec(line)![0].length;
    const step = Math.abs(width - previous);
    if (step >= 2 && step <= 8 && !line.startsWith('\t')) steps.set(step, (steps.get(step) ?? 0) + 1);
    previous = width;
  }
  if (tabs > spaces || (!spaces && (name === 'makefile' || name.endsWith('.mk') || name.endsWith('.go')))) return '\t';
  const [step] = [...steps].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0] ?? [4];
  return ' '.repeat(step);
}

export type Replacement = { from: number; to: number; text: string; start: number; end: number };

/** As VS Code. Undefined when nothing changes. A selection that ends at a line's start leaves that line alone. */
export function indentSelection(value: string, start: number, end: number, unit: string, outdent: boolean): Replacement | undefined {
  const multiline = value.slice(start, end).includes('\n');
  if (!outdent && !multiline) return { from: start, to: end, text: unit, start: start + unit.length, end: start + unit.length };
  const from = value.lastIndexOf('\n', start - 1) + 1;
  const last = end > start && value[end - 1] === '\n' ? end - 1 : end;
  const lineEnd = value.indexOf('\n', last);
  const to = lineEnd < 0 ? value.length : lineEnd;
  const width = unit === '\t' ? 4 : unit.length;
  let first = 0;
  const lines = value.slice(from, to).split('\n').map((line, index) => {
    const next = outdent ? line.slice(line.startsWith('\t') ? 1 : Math.min(width, /^ */.exec(line)![0].length))
      : line ? unit + line : line;
    if (index === 0) first = next.length - line.length;
    return next;
  });
  const text = lines.join('\n');
  if (text === value.slice(from, to)) return undefined;
  if (multiline) return { from, to, text, start: from, end: from + text.length };
  const caret = (offset: number) => Math.max(from, offset + first);
  return { from, to, text, start: caret(start), end: caret(end) };
}
