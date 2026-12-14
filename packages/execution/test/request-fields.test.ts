import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GoRawJSON, PfError } from '@polyforge/kernel';
import { requestText, stepArgs, type ArgSpec } from '../src/request.ts';

test('step args reject an unknown key, a wrong shape, and keep integer precision and raw bytes', () => {
  const recall = (spec: ArgSpec, text: string) => stepArgs(new GoRawJSON(text), spec);
  const Recall: ArgSpec = { q: 'string', tags: 'strings', limit: 'int' };
  assert.deepEqual(recall(Recall, '{"Q":"x","limit":9223372036854775807,"tags":["a"]}'),
    { q: 'x', limit: 9223372036854775807n, tags: ['a'] });
  assert.throws(() => recall(Recall, '{"Q":1,"Q":"y","bad":0}'), (e: unknown) => e instanceof PfError &&
    e.detail === 'the call\'s args: "q" must be a string');
  assert.throws(() => recall(Recall, '{"extra":0,"limit":"1"}'), /unknown field "extra"/);
  assert.throws(() => recall(Recall, '{"tags":[false]}'), /"tags" must be a list of strings/);
  assert.throws(() => recall(Recall, '{"limit":1.5}'), /"limit" must be an integer/);
  assert.deepEqual(recall(Recall, '{"limit":3e3}'), { limit: 3000 }, 'a non-integer spelling is its number');
  assert.throws(() => recall(Recall, '{"q":"x","project":"p"}'), /unknown field "project"/);
  assert.deepEqual(recall(Recall, 'null'), {});
  assert.deepEqual(recall(Recall, '  '), {});
  assert.deepEqual(stepArgs(undefined, Recall), {});
  assert.deepEqual(recall(Recall, '{"q":"a\\udcffb"}'), { q: 'a\uFFFDb' }, 'invalid UTF-8 decodes as U+FFFD');
  assert.throws(() => recall(Recall, '"x"'), /the args are a JSON object/);
  assert.throws(() => recall(Recall, '{"\u0085":1}'), /unknown field "\\u0085"/);
  assert.throws(() => recall(Recall, '{"\ufdcb\u{1fae9}":1}'), /unknown field "\\ufdcb\\U0001fae9"/);
});

test('step args decode a batch of ops: nested unknown keys refused, each op value keeps its raw bytes', () => {
  const Op: ArgSpec = {
    verb: 'string', key: 'string', labels: 'strings', relations: 'any', target: 'string',
    if: 'any', owner_message: 'any', name: 'string', value: 'raw',
  };
  const Batch: ArgSpec = { ops: { list: Op } };
  const batch = (text: string) => stepArgs(new GoRawJSON(text), Batch);
  assert.throws(() => batch('{"ops":[{"verb":"attrs","labels":"x"}]}'), /"labels" must be a list of strings/);
  assert.throws(() => batch('{"ops":[{"verb":"attrs","x":2}]}'), /unknown field "x"/);
  assert.throws(() => batch('{"ops":"x"}'), /"ops" must be a list/);
  const op = (batch('{"ops":[{"verb":"attrs","if":{"a":{"b":1}},"value":{"z":"\\udcff"}}]}').ops as Array<{ value?: GoRawJSON }>)[0]!;
  assert.equal(op.value?.text, '{"z":"\\udcff"}', 'a raw value keeps its bytes');
  const nested = batch('{"ops":[{"verb":"file","key":"K"},{"verb":"attrs","value":{"n":9007199254740993}}]}');
  const second = (nested.ops as Array<{ value?: GoRawJSON }>)[1]!;
  assert.equal(second.value?.text, '{"n":9007199254740993}', 'a nested value keeps its exact spelling');
});

test('analysis input ignores extra keys but names malformed fields', () => {
  assert.deepEqual(requestText(Buffer.from('{"MODE":"update","other":true}'), ['mode']), { mode: 'update' });
  assert.throws(() => requestText(Buffer.from('{"mode":[]}'), ['mode']), /body: json: cannot unmarshal array into Go struct field \.mode of type string/);
});
