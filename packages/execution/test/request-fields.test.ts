import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GoRawJSON, PfError } from '@polyforge/kernel';
import { requestText, stepArgs, type ArgSpec } from '../src/request.ts';
import { checkOp, type Op } from '../src/step/ops.ts';

test('step args reject an unknown key, a wrong shape', () => {
  const recall = (spec: ArgSpec, text: string) => stepArgs(new GoRawJSON(text), spec);
  const Recall: ArgSpec = { q: 'string', tags: 'strings', limit: 'int' };
  assert.deepEqual(recall(Recall, '{"q":"x","limit":7,"tags":["a"]}'),
    { q: 'x', limit: 7, tags: ['a'] });
  assert.throws(() => recall(Recall, '{"q":1,"bad":0}'), (e: unknown) => e instanceof PfError &&
    e.detail === 'the call\'s args: "q" must be a string');
  assert.throws(() => recall(Recall, '{"extra":0,"limit":"1"}'), /unknown field "extra"/);
  assert.throws(() => recall(Recall, '{"limit":"1","extra":0}'), /"limit" must be an integer/, 'the first defect in the text');
  assert.throws(() => recall(Recall, '{"Q":"x"}'), /unknown field "Q"/);
  assert.deepEqual(recall(Recall, '{"q":null,"limit":null,"tags":null}'), { tags: null });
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

test('step args decode a batch of ops: nested unknown keys refused, each op value and fence kept whole', () => {
  const Op: ArgSpec = {
    verb: 'string', key: 'string', labels: 'strings', relations: 'any', target: 'string',
    if: 'any', owner_message: 'any', name: 'string', value: 'raw',
  };
  const Batch: ArgSpec = { ops: { list: Op } };
  const batch = (text: string) => stepArgs(new GoRawJSON(text), Batch);
  assert.throws(() => batch('{"ops":[{"verb":"attrs","labels":"x"}]}'), /"labels" must be a list of strings/);
  assert.throws(() => batch('{"ops":[{"verb":"attrs","x":2}]}'), /unknown field "x"/);
  assert.throws(() => batch('{"ops":"x"}'), /"ops" must be a list/);
  const ops = batch('{"ops":[{"verb":"file","key":"K"},{"verb":"attrs","if":{"a":{"b":1}},"value":{"z":[null,{"y":"<"}]}}]}').ops;
  assert.deepEqual(JSON.parse(JSON.stringify(ops)), [{ verb: 'file', key: 'K' }, { verb: 'attrs', if: { a: { b: 1 } }, value: { z: [null, { y: '<' }] } }]);
  const [removal] = batch('{"ops":[{"verb":"attrs","target":"wi_1","name":"note","value":null}]}').ops as Op[];
  assert.equal(removal!.value!.text, 'null', 'a null value removes the attrs key');
  assert.equal(checkOp(removal!), null);
});

test('analysis input ignores extra keys but names malformed fields', () => {
  assert.deepEqual(requestText(Buffer.from('{"mode":"update","other":true}'), ['mode']), { mode: 'update' });
  assert.throws(() => requestText(Buffer.from('{"mode":[]}'), ['mode']), { code: 'DAEMON-400', detail: 'body: mode: expected a string, got a list' });
  assert.throws(() => requestText(Buffer.from('[]'), ['mode']), { detail: 'body: expected an object, got a list' });
  assert.deepEqual([requestText(Buffer.from(''), ['mode']), requestText(Buffer.from('null'), ['mode'])], [{}, {}]);
});
