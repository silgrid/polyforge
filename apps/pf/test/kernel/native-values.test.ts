import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reportJSON } from '../../src/verbs/doctor/verb.ts';
import { decodeMemoryMeta, memoryWriterLine } from '@polyforge/memory';

test('doctor --json carries a row’s items after its cell and omits them when there are none', () => {
  const doc = JSON.parse(reportJSON({ ok: true, checks: [
    { name: 'a', status: 'warn', detail: 'd', cell: 'default', items: [{ name: 'x', status: 'warn', detail: 'gone', hint: 'h' }, { subject: 's', name: 'y', status: 'pass' }] },
    { name: 'b', status: 'pass', detail: 'd', items: [] },
  ] })) as { checks: Record<string, unknown>[] };
  assert.deepEqual(Object.keys(doc.checks[0]!), ['name', 'status', 'detail', 'cell', 'items']);
  assert.deepEqual(doc.checks[0]!.items, [{ name: 'x', status: 'warn', detail: 'gone', hint: 'h' }, { subject: 's', name: 'y', status: 'pass' }]);
  assert.deepEqual(Object.keys((doc.checks[0]!.items as object[])[0]!), ['name', 'status', 'detail', 'hint']);
  assert.deepEqual(Object.keys(doc.checks[1]!), ['name', 'status', 'detail']);
});

test('doctor JSON keeps check order, required empty details, and omitted optional fields', () => {
  assert.equal(reportJSON({ ok: true, checks: null, cells: {} }), '{"ok":true,"checks":null}');
  assert.equal(reportJSON({ ok: false, checks: [
    { status: 'pass', name: 'a', detail: '', cell: '', items: [] },
    { status: 'fail', name: 'b', detail: '<', cell: 'z', items: [{ subject: 's', name: 'entry', status: 'fail', detail: '', hint: 'h' }] },
  ], cells: { z: { probe_error: 'err', execution_disabled: 'off', harnesses: {} }, a: { harnesses: { pi: { found: false, bin: 'pi' } } } } }),
  '{"ok":false,"checks":[{"name":"a","status":"pass","detail":""},{"name":"b","status":"fail","detail":"<","cell":"z","items":[{"subject":"s","name":"entry","status":"fail","hint":"h"}]}],"cells":{"z":{"execution_disabled":"off","probe_error":"err"},"a":{"harnesses":{"pi":{"bin":"pi","found":false}}}}}');
});

test('memory metadata keeps the writer values of any kind, and refuses a length that is no integer', () => {
  const view = decodeMemoryMeta(Buffer.from('{"content_len":9007199254740991,"writer_details":{"k":{ "x":1.0 },"a":"b"}}'));
  assert.equal(view.content_len, 9007199254740991);
  assert.equal(memoryWriterLine('step', view.writer_details), 'step (a=b, k={"x":1})');
  assert.throws(() => decodeMemoryMeta(Buffer.from('{"content_len":1.5}')), /metadata decode/);
});
