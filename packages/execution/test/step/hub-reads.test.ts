import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GoRawJSON } from '@polyforge/kernel';
import { hubVerb } from '../../src/step/stephub.ts';
import type { StepCall } from '../../src/step/stepcall.ts';
import { Fixture } from './fixtures.ts';

function caller(f: Fixture): StepCall {
  return {
    cell: f.cell, started: '', grants: { verbs: ['get', 'list'] }, previous: [],
    j: { wi: f.wi, slug: 'proj#1', model: f.model, project: 'proj', step: f.step, attempt: 1, capsuleDir: f.capDir },
    call: { kind: 'call', seq: 1, at: '', round: 1, step: f.step, verb: 'hub' },
  };
}

test('get preserves raw JSON bytes and escapes literal and pre-encoded references once', async t => {
  const f = new Fixture('wi_read');
  t.after(() => f.cleanup());
  const text = '{ "project":"proj", "n":9007199254740993, "extra":"\\u4e2d", "n":1.20e3 }';
  f.hub.handler = () => text + '\n';
  for (const [wi, segment] of [['proj#7', 'proj%237'], ['proj%237', 'proj%237'], ['a%2Fb%237', 'a%2Fb%237'], ['a%zz#7', 'a%25zz%237']]) {
    const r = await hubVerb(caller(f), 'get', new GoRawJSON(JSON.stringify({ wi })));
    assert.equal(r.status, 200);
    assert.deepEqual(Buffer.from(r.body), Buffer.from(text));
    assert.equal(f.hub.calls.at(-1)?.path, '/api/v1/work-items/' + segment);
  }
});

test('list keeps the sorted query, repeated attrs, int64 limit and page bytes', async t => {
  const f = new Fixture('wi_list');
  t.after(() => f.cleanup());
  const text = '{"items": [ {"seq":9007199254740993} ], "next_cursor":"a+b"}';
  f.hub.handler = () => text;
  const args = new GoRawJSON('{"attrs":["x=b #2","x=a~*"],"limit":9223372036854775807,"status":"ready","bundle":"develop"}');
  const r = await hubVerb(caller(f), 'list', args);
  assert.equal(r.status, 200);
  assert.deepEqual(Buffer.from(r.body), Buffer.from(text));
  assert.equal(f.hub.calls[0]?.path, '/api/v1/work-items?attr=x%3Ab+%232&attr=x%3Aa~%2A&bundle=develop&limit=9223372036854775807&project=proj&status=ready');
});
