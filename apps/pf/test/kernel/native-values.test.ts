import assert from 'node:assert/strict';
import { test } from 'node:test';
import { durationText, durationNs } from '../../src/kernel/duration.ts';
import { reportJSON } from '../../src/verbs/doctor/verb.ts';
import { watchQuery } from '../../src/transport/index.ts';
import { decodeMemoryMeta, memoryWriterLine } from '../../src/shared/memory.ts';

test('durations keep signed nanoseconds, compound units, fractions and both micro signs', () => {
  for (const [value, expected] of [
    ['1h2m3.004005006s', '1h2m3.004005006s'], ['-0.5ms', '-500µs'], ['+.5us', '500ns'],
    ['1µs1μs1ns', '2.001µs'], ['0', '0s'], ['1.s', '1s'], ['60m', '1h0m0s'], ['1.0000000001s', '1s'],
    ['-9223372036854775808ns', '-2562047h47m16.854775808s'], ['9223372036854775807ns', '2562047h47m16.854775807s'],
  ] as const) assert.equal(durationText(durationNs(value)!), expected, value);
  for (const invalid of ['1', '00', '1s ', '.s', '', '-', '1m-2s', '9223372036854775808ns', '1msx']) {
    assert.equal(durationNs(invalid), null, invalid);
  }
});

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

test('doctor JSON keeps check order, required empty details, omitted optional fields and sorted cell maps', () => {
  assert.equal(reportJSON({ ok: true, checks: null, cells: {} }), '{"ok":true,"checks":null}');
  assert.equal(reportJSON({ ok: false, checks: [
    { status: 'pass', name: 'a', detail: '', cell: '', items: [] },
    { status: 'fail', name: 'b', detail: '<', cell: 'z', items: [{ subject: 's', name: 'entry', status: 'fail', detail: '', hint: 'h' }] },
  ], cells: { z: { probe_error: 'err', execution_disabled: 'off', harnesses: {} }, a: { harnesses: { pi: { found: false, bin: 'pi' } } } } }),
  '{"ok":false,"checks":[{"name":"a","status":"pass","detail":""},{"name":"b","status":"fail","detail":"\\u003c","cell":"z","items":[{"subject":"s","name":"entry","status":"fail","hint":"h"}]}],"cells":{"a":{"harnesses":{"pi":{"bin":"pi","found":false}}},"z":{"execution_disabled":"off","probe_error":"err"}}}');
});

test('watch query keeps sorted keys, literal tilde, escaped punctuation and form spaces', () => {
  assert.equal(watchQuery({ step: 'a ~+!*', after: '1' }), 'after=1&step=a+~%2B%21%2A');
});

test('memory metadata keeps raw writer values and exact integer lengths', () => {
  const view = decodeMemoryMeta(Buffer.from('{"content_len":9007199254740993,"writer_details":{"k":{ "x":1.0 },"a":"b"}}'));
  assert.equal(view.content_len, 9007199254740993n);
  assert.equal(memoryWriterLine('step', view.writer_details), 'step (a=b, k={ "x":1.0 })');
  assert.throws(() => decodeMemoryMeta(Buffer.from('{"content_len":1.5}')), /metadata decode/);
});
