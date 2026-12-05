// carries: apps/client/src/renderer/file-edit.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFileEdits, editBase, fileText, indentSelection, indentUnit, isDirty, lineEnding, saveFailure, saveFileText } from '../src/renderer/file-edit.ts';
import type { EditBase, SaveOutcome } from '../src/renderer/file-edit.ts';

const quick = { timeout: 5_000 };
const v1 = '1'.repeat(64);
const v2 = '2'.repeat(64);
const v3 = '3'.repeat(64);

test('a file is editable whole, with its version, writable, and one kind of line break', quick, () => {
  assert.deepEqual(editBase({ text: 'a\nb\n', truncated: false, version: v1, writable: true }), { text: 'a\nb\n', version: v1, eol: 'lf' });
  // A textarea has LF only: a CRLF file is edited with LF and saved with CRLF again.
  assert.deepEqual(editBase({ text: '\uFEFFa\r\nb\r\n', truncated: false, version: v1, writable: true }), { text: '\uFEFFa\nb\n', version: v1, eol: 'crlf' });
  assert.equal(fileText('a\nb\n', 'crlf'), 'a\r\nb\r\n');
  assert.equal(fileText('a\nb\n', 'lf'), 'a\nb\n');
  assert.deepEqual(editBase({ text: '', truncated: false, version: v1, writable: true }), { text: '', version: v1, eol: 'lf' });
  assert.deepEqual([lineEnding('one line'), lineEnding('a\r\nb'), lineEnding('a\r\nb\n'), lineEnding('a\rb'), lineEnding('a\nb\r')],
    ['lf', 'crlf', undefined, undefined, undefined]);
  // Read-only, with the reason the panel shows.
  assert.deepEqual(editBase({ text: 'a', truncated: true }), { readOnly: '超过 256 KB 的文件只读。' });
  assert.deepEqual(editBase({ text: 'a', truncated: false, version: v1, writable: false }),
    { readOnly: '主机不能改写此文件（无写入权限、有其他硬链接或会话只读），只读。' });
  // A host that offers no edit (no version): read-only as the panel always was, nothing to explain.
  assert.deepEqual(editBase({ text: 'a', truncated: false }), { readOnly: null });
  assert.deepEqual(editBase({ text: 'a\r\nb\n', truncated: false, version: v1, writable: true }), { readOnly: '文件混用了 CRLF 与 LF 换行，只读。' });
});

/** A save sender whose answers the test releases one by one. */
function host() {
  const sent: { id: string; path: string; text: string; version: string }[] = [];
  const pending: ((outcome: SaveOutcome) => void)[] = [];
  const send = (id: string, path: string, text: string, version: string) => {
    sent.push({ id, path, text, version });
    return new Promise<SaveOutcome>(resolve => pending.push(resolve));
  };
  const answer = async (outcome: SaveOutcome) => {
    pending.shift()!(outcome);
    await new Promise(resolve => setImmediate(resolve));
  };
  return { sent, send, answer };
}

const base = (text: string, version = v1, eol: EditBase['eol'] = 'lf'): EditBase => ({ text, version, eol });

test('an edit is dirty until saved; the save sends the file\'s line breaks against the version it started from', quick, async () => {
  const { sent, send, answer } = host();
  const edits = createFileEdits(send);
  let notified = 0;
  edits.subscribe(() => notified++);
  edits.load('s1', 'a.txt', base('one\ntwo\n', v1, 'crlf'));
  assert.equal(isDirty(edits.get('s1', 'a.txt')), false);
  assert.deepEqual(edits.dirtyPaths('s1'), []);
  // Nothing to save: no request.
  await edits.save('s1', 'a.txt');
  assert.equal(sent.length, 0);
  edits.edit('s1', 'a.txt', 'one\n2\n');
  assert.equal(isDirty(edits.get('s1', 'a.txt')), true);
  assert.deepEqual(edits.dirtyPaths('s1'), ['a.txt']);
  assert.equal(edits.anyDirty(), true);
  // The same snapshot until something changes (useSyncExternalStore).
  assert.equal(edits.dirtyPaths('s1'), edits.dirtyPaths('s1'));
  // Back to the file's text: clean again.
  edits.edit('s1', 'a.txt', 'one\ntwo\n');
  assert.deepEqual(edits.dirtyPaths('s1'), []);
  edits.edit('s1', 'a.txt', 'one\n2\n');

  const saving = edits.save('s1', 'a.txt');
  assert.equal(edits.get('s1', 'a.txt')?.saving, true);
  // A second Ctrl+S while the first runs sends nothing.
  await edits.save('s1', 'a.txt');
  assert.deepEqual(sent, [{ id: 's1', path: 'a.txt', text: 'one\r\n2\r\n', version: v1 }]);
  await answer({ kind: 'saved', version: v2 });
  await saving;
  const saved = edits.get('s1', 'a.txt')!;
  assert.deepEqual([saved.base, saved.saving, saved.outcome, isDirty(saved)], [base('one\n2\n', v2, 'crlf'), false, { kind: 'saved' }, false]);
  assert.equal(edits.anyDirty(), false);
  // The next save starts from the saved version.
  edits.edit('s1', 'a.txt', 'one\n2\n3\n');
  assert.equal(edits.get('s1', 'a.txt')?.outcome, undefined);
  const next = edits.save('s1', 'a.txt');
  await answer({ kind: 'saved', version: v3 });
  await next;
  assert.equal(sent[1].version, v2);
  assert.ok(notified > 0);
});

test('typing during a save stays unsaved on the saved text', quick, async () => {
  const { sent, send, answer } = host();
  const edits = createFileEdits(send);
  edits.load('s1', 'a.txt', base('a'));
  edits.edit('s1', 'a.txt', 'ab');
  const saving = edits.save('s1', 'a.txt');
  edits.edit('s1', 'a.txt', 'abc');
  await answer({ kind: 'saved', version: v2 });
  await saving;
  const edit = edits.get('s1', 'a.txt')!;
  assert.deepEqual([edit.base.text, edit.base.version, edit.text, isDirty(edit)], ['ab', v2, 'abc', true]);
  assert.equal(sent[0].text, 'ab');
});

test('a file changed elsewhere: the save answers changed; 仍然覆盖 sends * and 重新载入 drops the edit', quick, async () => {
  const { sent, send, answer } = host();
  const edits = createFileEdits(send);
  edits.load('s1', 'a.txt', base('a'));
  edits.edit('s1', 'a.txt', 'mine');
  const first = edits.save('s1', 'a.txt');
  await answer({ kind: 'changed' });
  await first;
  assert.deepEqual(edits.get('s1', 'a.txt')?.outcome, { kind: 'changed' });
  assert.equal(isDirty(edits.get('s1', 'a.txt')), true);
  // 仍然覆盖.
  const forced = edits.save('s1', 'a.txt', { overwrite: true });
  await answer({ kind: 'saved', version: v2 });
  await forced;
  assert.deepEqual(sent.map(item => item.version), [v1, '*']);
  assert.equal(isDirty(edits.get('s1', 'a.txt')), false);

  // 重新载入: the edit goes; the file's new read starts a new one.
  edits.edit('s1', 'a.txt', 'mine again');
  const again = edits.save('s1', 'a.txt');
  await answer({ kind: 'changed' });
  await again;
  edits.discard('s1', 'a.txt');
  assert.equal(edits.get('s1', 'a.txt'), undefined);
  assert.equal(edits.anyDirty(), false);
  edits.load('s1', 'a.txt', base('theirs', v3));
  assert.deepEqual(edits.get('s1', 'a.txt')?.text, 'theirs');
});

test('a failed save keeps the edit and says why; a save discarded meanwhile changes nothing', quick, async () => {
  const { send, answer } = host();
  const edits = createFileEdits(send);
  edits.load('s1', 'a.txt', base('a'));
  edits.edit('s1', 'a.txt', 'b');
  const failed = edits.save('s1', 'a.txt');
  await answer({ kind: 'failed', message: '文件已不存在，未保存。' });
  await failed;
  assert.deepEqual(edits.get('s1', 'a.txt')?.outcome, { kind: 'failed', message: '文件已不存在，未保存。' });
  assert.equal(edits.get('s1', 'a.txt')?.text, 'b');
  // The tab closed and opened again while a save ran: the new edit is left alone.
  const late = edits.save('s1', 'a.txt');
  edits.discard('s1', 'a.txt');
  edits.load('s1', 'a.txt', base('fresh', v2));
  await answer({ kind: 'saved', version: v3 });
  await late;
  assert.deepEqual(edits.get('s1', 'a.txt')?.base, base('fresh', v2));
  assert.equal(edits.get('s1', 'a.txt')?.outcome, undefined);
});

test('a new read replaces a clean edit and keeps an unsaved one; edits are per session', quick, () => {
  const edits = createFileEdits(async () => ({ kind: 'changed' }));
  edits.load('s1', 'a.txt', base('a'));
  edits.load('s1', 'a.txt', base('a2', v2));
  assert.equal(edits.get('s1', 'a.txt')?.text, 'a2');
  edits.edit('s1', 'a.txt', 'mine');
  // 刷新文件 after the agent wrote it: the unsaved edit stays against the version it started from.
  edits.load('s1', 'a.txt', base('agent', v3));
  assert.deepEqual([edits.get('s1', 'a.txt')?.text, edits.get('s1', 'a.txt')?.base.version], ['mine', v2]);
  // Another session's file of the same path is its own.
  edits.load('s2', 'a.txt', base('other'));
  assert.equal(edits.get('s2', 'a.txt')?.text, 'other');
  edits.load('s2', 'b.txt', base('b'));
  edits.edit('s2', 'b.txt', 'b!');
  assert.deepEqual([edits.dirtyPaths('s1'), edits.dirtyPaths('s2')], [['a.txt'], ['b.txt']]);
  edits.discard('s1', 'a.txt');
  assert.deepEqual([edits.dirtyPaths('s1'), edits.anyDirty()], [[], true]);
});

test('a save is a PUT of the text with If-Match; its answer maps to saved, changed or a reason', quick, async t => {
  const calls: { url: string; init: RequestInit }[] = [];
  let reply: Response = Response.json({ path: 'd/a b.txt', version: v2, size: 3 });
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return reply;
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = original; });
  assert.deepEqual(await saveFileText('s/1', 'd/a b.txt', 'new', v1), { kind: 'saved', version: v2 });
  assert.equal(calls[0].url, '/api/sessions/s%2F1/file-text?path=d%2Fa+b.txt');
  assert.equal(calls[0].init.method, 'PUT');
  assert.equal(calls[0].init.body, 'new');
  assert.deepEqual(calls[0].init.headers, { 'content-type': 'text/plain; charset=utf-8', 'if-match': `"${v1}"` });
  reply = Response.json({ path: 'a', version: v2, size: 3 });
  await saveFileText('s1', 'a', 'x', '*');
  assert.equal((calls[1].init.headers as Record<string, string>)['if-match'], '*');
  reply = Response.json({ error: 'Session file changed since it was read.' }, { status: 412 });
  assert.deepEqual(await saveFileText('s1', 'a', 'x', v1), { kind: 'changed' });
  reply = Response.json({ error: 'Editing is limited to 256 KiB.' }, { status: 413 });
  assert.deepEqual(await saveFileText('s1', 'a', 'x', v1), { kind: 'failed', message: '超过 256 KB，未保存。' });
  reply = Response.json({ ok: true });
  assert.deepEqual(await saveFileText('s1', 'a', 'x', v1), { kind: 'failed', message: '主机未确认保存结果，请重新载入核对。' });
  globalThis.fetch = (async () => { throw new TypeError('Failed to fetch'); }) as typeof fetch;
  const offline = await saveFileText('s1', 'a', 'x', v1);
  assert.equal(offline.kind, 'failed');
  assert.match((offline as { message: string }).message, /^无法连接主机，未保存/);
});

test('a refused save reads in the page\'s language', quick, () => {
  assert.equal(saveFailure(404), '文件已不存在，未保存。');
  assert.equal(saveFailure(409, '工作空间已删除，此会话只读：可以查看、复制，或另起新会话继续。'), '工作空间已删除，此会话只读：可以查看、复制，或另起新会话继续。');
  assert.equal(saveFailure(409, 'Session file path changed.'), '文件路径已变化，未保存。');
  assert.equal(saveFailure(415), '文件已不是 UTF-8 文本，或新内容含控制字符，未保存。');
  assert.equal(saveFailure(503), '主机暂时无法保存（HTTP 503），请稍后重试。');
  assert.equal(saveFailure(428), '无法保存（HTTP 428）。');
});

test('Tab indents by the file\'s own step: tabs, or spaces of the most common width', quick, () => {
  assert.equal(indentUnit('func main() {\n\tfmt.Println()\n}\n', 'main.go'), '\t');
  assert.equal(indentUnit('all:\n', 'Makefile'), '\t');
  assert.equal(indentUnit('if x:\n    y()\n    if z:\n        w()\n', 'a.py'), '    ');
  // A doc comment's one-space step does not count.
  assert.equal(indentUnit('/**\n * doc\n */\nexport function f() {\n  return 1;\n}\n', 'a.ts'), '  ');
  assert.equal(indentUnit('no indentation', 'notes.txt'), '    ');
});

test('Tab and Shift+Tab indent the caret, a selection within a line, and whole lines', quick, () => {
  const apply = (value: string, start: number, end: number, unit: string, outdent: boolean) => {
    const change = indentSelection(value, start, end, unit, outdent);
    return change && { text: value.slice(0, change.from) + change.text + value.slice(change.to), start: change.start, end: change.end };
  };
  // A caret: the unit at the caret.
  assert.deepEqual(apply('ab', 1, 1, '  ', false), { text: 'a  b', start: 3, end: 3 });
  // A selection within a line is replaced, as in VS Code.
  assert.deepEqual(apply('abc', 0, 2, '\t', false), { text: '\tc', start: 1, end: 1 });
  // Across lines: each non-empty line, the lines stay selected; the line where a selection ends at its start is left.
  assert.deepEqual(apply('a\n\nb\nc', 0, 4, '  ', false), { text: '  a\n\n  b\nc', start: 0, end: 8 });
  assert.deepEqual(apply('a\nb\nc', 0, 4, '  ', false), { text: '  a\n  b\nc', start: 0, end: 7 });
  // Shift+Tab takes one level off each line: a tab, or up to the unit's width of spaces.
  assert.deepEqual(apply('    a\n  b\n\tc', 0, 12, '    ', true), { text: 'a\nb\nc', start: 0, end: 5 });
  assert.deepEqual(apply('x\n      y', 6, 6, '\t', true), { text: 'x\n  y', start: 2, end: 2 });
  assert.deepEqual(apply('x\n    y', 7, 7, '  ', true), { text: 'x\n  y', start: 5, end: 5 });
  // Nothing to take off: no change (no empty undo step).
  assert.equal(apply('a\nb', 0, 3, '  ', true), undefined);
});

test('a phone\'s 缩进 indents the caret\'s whole line, an empty one too, as VS Code\'s Indent Line; across lines as Tab', quick, () => {
  const apply = (value: string, start: number, end: number) => {
    const change = indentSelection(value, start, end, '  ', false, true);
    return change && { text: value.slice(0, change.from) + change.text + value.slice(change.to), start: change.start, end: change.end };
  };
  assert.deepEqual(apply('x\nab', 4, 4), { text: 'x\n  ab', start: 6, end: 6 });
  assert.deepEqual(apply('x\nabc', 3, 4), { text: 'x\n  abc', start: 5, end: 6 });
  assert.deepEqual(apply('x\n\ny', 2, 2), { text: 'x\n  \ny', start: 4, end: 4 });
  assert.deepEqual(apply('a\n\nb\nc', 0, 4), { text: '  a\n\n  b\nc', start: 0, end: 8 });
});
