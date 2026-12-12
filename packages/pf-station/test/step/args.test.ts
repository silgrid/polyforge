// args (polyforge#286 dev.29 E1; Go: stepcall.go decodeArgs — json.Decoder with DisallowUnknownFields): the call's
// args decoded strictly, refused with Go's own words. The expected texts are what Go 1.26's encoding/json answers
// for the same input and struct shapes (probed with go run, see the E1 handoff).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GoRawJSON } from '../../../kernel/src/index.ts';
import { go } from '../../../contract/index.ts';
import { PfError } from '@polyforge/kernel';
import { decodeArgs } from '../../src/step/index.ts';

const T = { timeout: 10_000 };
const Recall = go.struct('main.Recall', () => [go.field('q', go.string), go.field('tags', go.slice(go.string)), go.field('limit', go.int)]);
const Owner = go.struct('main.OwnerMessage', () => [go.field('words', go.string)]);
const Op = go.struct('main.Op', () => [
  go.field('verb', go.string),
  go.field('labels', go.slice(go.string), 'omitempty'),
  go.field('if', go.map(go.any), 'omitempty'),
  go.field('owner_message', go.ptr(Owner), 'omitempty'),
  go.field('value', go.raw, 'omitempty'),
]);
const Batch = go.struct('main.Batch', () => [go.field('ops', go.slice(Op))]);
const Anon = go.struct('', () => [go.field('id', go.string)]);

function refusal(t: Parameters<typeof decodeArgs>[0], raw: string): string {
  try {
    decodeArgs(t, new GoRawJSON(raw));
  } catch (e) {
    assert.ok(e instanceof PfError && e.code === 'DAEMON-400');
    return e.detail;
  }
  return '';
}

test("decodeArgs: Go's strict-decode refusals, word for word", T, () => {
  const cases: Array<[Parameters<typeof decodeArgs>[0], string, string]> = [
    [Recall, '{"q":"x","project":"p"}', 'json: unknown field "project"'],
    [Recall, '{"q":1}', 'json: cannot unmarshal number into Go struct field Recall.q of type string'],
    [Recall, '{"tags":"a"}', 'json: cannot unmarshal string into Go struct field Recall.tags of type []string'],
    [Recall, '{"limit":1.5}', 'json: cannot unmarshal number 1.5 into Go struct field Recall.limit of type int'],
    [Recall, '{"Q":"x","limit":"5"}', 'json: cannot unmarshal string into Go struct field Recall.limit of type int'],
    [Recall, '"x"', 'json: cannot unmarshal string into Go value of type main.Recall'],
    [Batch, '{"ops":[{"verb":"attrs","labels":"x"}]}', 'json: cannot unmarshal string into Go struct field Op.ops.labels of type []string'],
    [Batch, '{"ops":[{"verb":"attrs","owner_message":{"words":1}}]}', 'json: cannot unmarshal number into Go struct field OwnerMessage.ops.owner_message.words of type string'],
    [Batch, '{"ops":[{"verb":"attrs","owner_message":{"nope":1}}]}', 'json: unknown field "nope"'],
    [Batch, '{"ops":[{"verb":"attrs","if":{"a":{"b":1}},"value":{"z":1},"x":2}]}', 'json: unknown field "x"'],
    [Anon, '{"id":true}', 'json: cannot unmarshal bool into Go struct field .id of type string'],
  ];
  for (const [t, raw, want] of cases) assert.equal(refusal(t, raw), "the call's args: " + want, raw);
});

test('decodeArgs: empty args are {}, null the zero struct, keys case-folded, invalid UTF-8 decoded as U+FFFD', T, () => {
  assert.deepEqual(decodeArgs(Recall, undefined), {});
  assert.deepEqual(decodeArgs(Recall, new GoRawJSON('  ')), {});
  assert.deepEqual(decodeArgs(Recall, new GoRawJSON('null')), {});
  assert.deepEqual(decodeArgs(Recall, new GoRawJSON('{"Q":"x","LIMIT":5}')), { q: 'x', limit: 5 });
  assert.deepEqual(decodeArgs(Recall, new GoRawJSON('{"q":"a\udcffb"}')), { q: 'a�b' });
  const op = decodeArgs(Op, new GoRawJSON('{"verb":"attrs","value":{"z":"\udcff"}}')) as { value?: GoRawJSON };
  assert.equal(op.value?.text, '{"z":"\udcff"}', 'a RawMessage keeps its bytes');
});
