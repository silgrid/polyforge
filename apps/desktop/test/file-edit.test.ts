// carries: packages/ui/src/files/file-edit.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFileEdits, editBase, fileText, indentSelection, indentUnit, isDirty, lineEnding, saveFailure, saveFileText } from '@polyforge/ui/files/model';
import type { EditBase, SaveOutcome } from '@polyforge/ui/files/model';

const quick = { timeout: 5_000 };
const v1 = '1'.repeat(64);
const v2 = '2'.repeat(64);
const v3 = '3'.repeat(64);

test('a file is editable whole, with its version, writable, and one kind of line break', quick, () => {
  assert.deepEqual(editBase({ text: 'a\nb\n', truncated: false, version: v1, writable: true }), { text: 'a\nb\n', version: v1, eol: 'lf' });
  assert.deepEqual(editBase({ text: '\uFEFFa\r\nb\r\n', truncated: false, version: v1, writable: true }), { text: '\uFEFFa\nb\n', version: v1, eol: 'crlf' });
  assert.equal(fileText('a\nb\n', 'crlf'), 'a\r\nb\r\n');
  assert.equal(fileText('a\nb\n', 'lf'), 'a\nb\n');
  assert.deepEqual(editBase({ text: '', truncated: false, version: v1, writable: true }), { text: '', version: v1, eol: 'lf' });
  assert.deepEqual([lineEnding('one line'), lineEnding('a\r\nb'), lineEnding('a\r\nb\n'), lineEnding('a\rb'), lineEnding('a\nb\r')],
    ['lf', 'crlf', undefined, undefined, undefined]);
  assert.deepEqual(editBase({ text: 'a', truncated: true }), { readOnly: '超过 256 KB 的文件只读。' });
  assert.deepEqual(editBase({ text: 'a', truncated: false, version: v1, writable: false }),
    { readOnly: '主机不能改写此文件（无写入权限、有其他硬链接或会话只读），只读。' });
  assert.deepEqual(editBase({ text: 'a', truncated: false }), { readOnly: null });
  assert.deepEqual(editBase({ text: 'a\r\nb\n', truncated: false, version: v1, writable: true }), { readOnly: '文件混用了 CRLF 与 LF 换行，只读。' });
});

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

const a = '/w/one/a.txt';
const at = { id: 'workspace-one', path: 'a.txt' };
const base = (text: string, version = v1, eol: EditBase['eol'] = 'lf'): EditBase => ({ text, version, eol });

test('an edit is dirty until saved; the save sends the file\'s line breaks against the version it started from', quick, async () => {
  const { sent, send, answer } = host();
  const edits = createFileEdits(send);
  let notified = 0;
  edits.subscribe(() => notified++);
  edits.load(a, base('one\ntwo\n', v1, 'crlf'));
  assert.equal(isDirty(edits.get(a)), false);
  assert.deepEqual(edits.dirtyFiles(), []);
  await edits.save(a, at);
  assert.equal(sent.length, 0);
  edits.edit(a, 'one\n2\n');
  assert.equal(isDirty(edits.get(a)), true);
  assert.deepEqual(edits.dirtyFiles(), [a]);
  assert.equal(edits.anyDirty(), true);
  assert.equal(edits.dirtyFiles(), edits.dirtyFiles());
  edits.edit(a, 'one\ntwo\n');
  assert.deepEqual(edits.dirtyFiles(), []);
  edits.edit(a, 'one\n2\n');

  const saving = edits.save(a, at);
  assert.equal(edits.get(a)?.saving, true);
  await edits.save(a, at);
  assert.deepEqual(sent, [{ ...at, text: 'one\r\n2\r\n', version: v1 }]);
  await answer({ kind: 'saved', version: v2 });
  await saving;
  const saved = edits.get(a)!;
  assert.deepEqual([saved.base, saved.saving, saved.outcome, isDirty(saved)], [base('one\n2\n', v2, 'crlf'), false, { kind: 'saved' }, false]);
  assert.equal(edits.anyDirty(), false);
  edits.edit(a, 'one\n2\n3\n');
  assert.equal(edits.get(a)?.outcome, undefined);
  const next = edits.save(a, at);
  await answer({ kind: 'saved', version: v3 });
  await next;
  assert.equal(sent[1].version, v2);
  assert.ok(notified > 0);
});

test('typing during a save stays unsaved on the saved text', quick, async () => {
  const { sent, send, answer } = host();
  const edits = createFileEdits(send);
  edits.load(a, base('a'));
  edits.edit(a, 'ab');
  const saving = edits.save(a, at);
  edits.edit(a, 'abc');
  await answer({ kind: 'saved', version: v2 });
  await saving;
  const edit = edits.get(a)!;
  assert.deepEqual([edit.base.text, edit.base.version, edit.text, isDirty(edit)], ['ab', v2, 'abc', true]);
  assert.equal(sent[0].text, 'ab');
});

test('a file changed elsewhere: the save answers changed; 仍然覆盖 sends * and 重新载入 drops the edit', quick, async () => {
  const { sent, send, answer } = host();
  const edits = createFileEdits(send);
  edits.load(a, base('a'));
  edits.edit(a, 'mine');
  const first = edits.save(a, at);
  await answer({ kind: 'changed' });
  await first;
  assert.deepEqual(edits.get(a)?.outcome, { kind: 'changed' });
  assert.equal(isDirty(edits.get(a)), true);
  const forced = edits.save(a, at, { overwrite: true });
  await answer({ kind: 'saved', version: v2 });
  await forced;
  assert.deepEqual(sent.map(item => item.version), [v1, '*']);
  assert.equal(isDirty(edits.get(a)), false);

  edits.edit(a, 'mine again');
  const again = edits.save(a, at);
  await answer({ kind: 'changed' });
  await again;
  edits.discard(a);
  assert.equal(edits.get(a), undefined);
  assert.equal(edits.anyDirty(), false);
  edits.load(a, base('theirs', v3));
  assert.deepEqual(edits.get(a)?.text, 'theirs');
});

test('a failed save keeps the edit and says why; a save discarded meanwhile changes nothing', quick, async () => {
  const { send, answer } = host();
  const edits = createFileEdits(send);
  edits.load(a, base('a'));
  edits.edit(a, 'b');
  const failed = edits.save(a, at);
  await answer({ kind: 'failed', message: '文件已不存在，未保存。' });
  await failed;
  assert.deepEqual(edits.get(a)?.outcome, { kind: 'failed', message: '文件已不存在，未保存。' });
  assert.equal(edits.get(a)?.text, 'b');
  const late = edits.save(a, at);
  edits.discard(a);
  edits.load(a, base('fresh', v2));
  await answer({ kind: 'saved', version: v3 });
  await late;
  assert.deepEqual(edits.get(a)?.base, base('fresh', v2));
  assert.equal(edits.get(a)?.outcome, undefined);
});

test('a save goes to where the file is now, and without such a place fails with the reason', quick, async () => {
  const { sent, send, answer } = host();
  const edits = createFileEdits(send);
  edits.load(a, base('a'));
  edits.edit(a, 'b');
  await edits.save(a, { missing: '目录不在了。' });
  assert.deepEqual([sent.length, edits.get(a)?.outcome, edits.get(a)?.text], [0, { kind: 'failed', message: '目录不在了。' }, 'b']);
  const saving = edits.save(a, { id: 'talk-2', path: 'one/a.txt' });
  await answer({ kind: 'saved', version: v2 });
  await saving;
  assert.deepEqual(sent, [{ id: 'talk-2', path: 'one/a.txt', text: 'b', version: v1 }]);
});

test('a new read replaces a clean edit and keeps an unsaved one; edits are per file', quick, () => {
  const edits = createFileEdits(async () => ({ kind: 'changed' }));
  const twin = '/w/two/a.txt', b = '/w/two/b.txt';
  edits.load(a, base('a'));
  edits.load(a, base('a2', v2));
  assert.equal(edits.get(a)?.text, 'a2');
  edits.edit(a, 'mine');
  edits.load(a, base('agent', v3));
  assert.deepEqual([edits.get(a)?.text, edits.get(a)?.base.version], ['mine', v2]);
  edits.load(twin, base('other'));
  assert.equal(edits.get(twin)?.text, 'other');
  edits.load(b, base('b'));
  edits.edit(b, 'b!');
  assert.deepEqual(edits.dirtyFiles(), [a, b]);
  edits.discard(a);
  assert.deepEqual([edits.dirtyFiles(), edits.anyDirty()], [[b], true]);
});

test('renaming a file or folder moves edits below it to the new path and notifies subscribers', quick, () => {
  const edits = createFileEdits(async () => ({ kind: 'changed' }));
  let notified = 0;
  edits.subscribe(() => notified++);
  edits.load('/w/one/docs/a.txt', base('a'));
  edits.edit('/w/one/docs/a.txt', 'a!');
  edits.load('/w/one/docs/sub/b.txt', base('b'));
  edits.edit('/w/one/docs/sub/b.txt', 'b!');
  edits.load('/w/one/other.txt', base('c'));
  edits.edit('/w/one/other.txt', 'c!');
  notified = 0;

  edits.rename('/w/one/docs/a.txt', '/w/one/docs/a2.txt');
  assert.equal(edits.get('/w/one/docs/a.txt'), undefined);
  assert.equal(edits.get('/w/one/docs/a2.txt')?.text, 'a!');
  assert.deepEqual(edits.dirtyFiles(), ['/w/one/docs/sub/b.txt', '/w/one/other.txt', '/w/one/docs/a2.txt']);
  assert.equal(notified, 1);

  edits.rename('/w/one/docs', '/w/one/manual');
  assert.equal(edits.get('/w/one/docs/a2.txt'), undefined);
  assert.equal(edits.get('/w/one/docs/sub/b.txt'), undefined);
  assert.equal(edits.get('/w/one/manual/a2.txt')?.text, 'a!');
  assert.equal(edits.get('/w/one/manual/sub/b.txt')?.text, 'b!');
  assert.equal(edits.get('/w/one/other.txt')?.text, 'c!');
  assert.deepEqual(edits.dirtyFiles(), ['/w/one/other.txt', '/w/one/manual/sub/b.txt', '/w/one/manual/a2.txt']);
  assert.equal(notified, 2);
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
  assert.equal(indentUnit('/**\n * doc\n */\nexport function f() {\n  return 1;\n}\n', 'a.ts'), '  ');
  assert.equal(indentUnit('no indentation', 'notes.txt'), '    ');
});

test('Tab and Shift+Tab indent the caret, a selection within a line, and whole lines', quick, () => {
  const apply = (value: string, start: number, end: number, unit: string, outdent: boolean) => {
    const change = indentSelection(value, start, end, unit, outdent);
    return change && { text: value.slice(0, change.from) + change.text + value.slice(change.to), start: change.start, end: change.end };
  };
  assert.deepEqual(apply('ab', 1, 1, '  ', false), { text: 'a  b', start: 3, end: 3 });
  assert.deepEqual(apply('abc', 0, 2, '\t', false), { text: '\tc', start: 1, end: 1 });
  assert.deepEqual(apply('a\n\nb\nc', 0, 4, '  ', false), { text: '  a\n\n  b\nc', start: 0, end: 8 });
  assert.deepEqual(apply('a\nb\nc', 0, 4, '  ', false), { text: '  a\n  b\nc', start: 0, end: 7 });
  assert.deepEqual(apply('    a\n  b\n\tc', 0, 12, '    ', true), { text: 'a\nb\nc', start: 0, end: 5 });
  assert.deepEqual(apply('x\n      y', 6, 6, '\t', true), { text: 'x\n  y', start: 2, end: 2 });
  assert.deepEqual(apply('x\n    y', 7, 7, '  ', true), { text: 'x\n  y', start: 5, end: 5 });
  assert.equal(apply('a\nb', 0, 3, '  ', true), undefined);
});

for (const order of ['the rename', 'the save'] as const) test(`a file renamed while it is being saved ends saved at its new path: ${order} answers first`, quick, async () => {
  const sent = Promise.withResolvers<{ kind: 'saved'; version: string }>();
  const edits = createFileEdits(() => sent.promise);
  const renamed = '/w/one/b.txt';
  edits.load(a, base('a'));
  edits.edit(a, 'a!');
  const saving = edits.save(a, { id: 'one', path: 'a.txt' });
  if (order === 'the rename') edits.rename(a, renamed);
  sent.resolve({ kind: 'saved', version: v2 });
  await saving;
  if (order === 'the save') edits.rename(a, renamed);
  assert.equal(edits.get(a), undefined);
  assert.deepEqual([edits.get(renamed)?.saving, edits.get(renamed)?.base.version, edits.anyDirty()], [false, v2, false]);
});
