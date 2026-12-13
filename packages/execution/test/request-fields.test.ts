import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GoRawJSON, PfError } from '@polyforge/kernel';
import { requestText, stepInput } from '../src/request.ts';

test('step fields reject the first invalid occurrence and retain integer precision', () => {
  const recall = (text: string) => stepInput(new GoRawJSON(text), ['q'], { limit: 'limit', list: 'tags' });
  assert.deepEqual(recall('{"Q":"x","limit":9223372036854775807,"tags":["a"]}'),
    { q: 'x', limit: 9223372036854775807n, tags: ['a'] });
  assert.throws(() => recall('{"Q":1,"Q":"y","bad":0}'), (e: unknown) => e instanceof PfError &&
    e.detail === "the call's args: json: cannot unmarshal number into Go struct field .q of type string");
  assert.throws(() => recall('{"extra":0,"limit":"1"}'), /unknown field "extra"/);
  assert.throws(() => recall('{"tags":[false]}'), /field \.tags of type string/);
  assert.deepEqual(recall('null'), {});
  assert.throws(() => recall('{"limit":3e3}'), /cannot unmarshal number 3e3 into Go value of kind int/);
  assert.deepEqual(recall('{"tags":["a"],"tags":[null]}'), { tags: ['a'] });
  assert.throws(() => recall('{"\u0085":1}'), /unknown field "\\u0085"/);
  assert.throws(() => recall('{"\ufdcb\u{1fae9}":1}'), /unknown field "\\ufdcb\\U0001fae9"/);
});

test('analysis input ignores extra keys but names malformed fields', () => {
  assert.deepEqual(requestText(Buffer.from('{"MODE":"update","other":true}'), ['mode']), { mode: 'update' });
  assert.throws(() => requestText(Buffer.from('{"mode":[]}'), ['mode']), /body: json: cannot unmarshal array into Go struct field \.mode of type string/);
});
