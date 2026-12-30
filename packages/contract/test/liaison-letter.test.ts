import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cameId, cameText, learnedProject, learnId, learnText, passedLine, passedTo, writtenWords } from '@polyforge/contract';

test('a session named like a quote, and letters without a word on a line, keep to their own words', () => {
  const from = { mine: true, agent: 'session' as const, name: '> 引用：开头' };
  const text = cameText({ hub: '', signal: 'm-1', letters: [{ from, text: '\n第二行\n' }, { from, text: '| 表 | 格 |' }] }, [], []);
  assert.equal(writtenWords({ id: cameId('', 'm-1'), text }), '\n第二行\n\n\n| 表 | 格 |');
  assert.equal(writtenWords({ id: 'm-1', text: '> 别的信原样' }), '> 别的信原样');
});

test('what the liaison was asked to learn is named by its project', () => {
  const id = `${learnId('red', 'demo/web')}1`;
  assert.equal(learnedProject(id), 'demo/web');
  assert.equal(learnedProject(cameId('red', 'learn')), undefined);
  assert.equal(writtenWords({ id, text: learnText({ hub: 'red', project: 'demo/web', workspace: '/w' }) }), '绑定了项目「demo/web」');
});

test('whom a letter was passed to is read from the receipts alone', () => {
  assert.deepEqual(passedTo(`${passedLine('msg_1', 'agent:a-1@localhost')}warning\n${passedLine('msg_2', 'agent:b-2@localhost')}`), ['a-1', 'b-2']);
  assert.deepEqual(passedTo('pf msg pass msg_1 --to agent:a-1@localhost\nsent msg_1 to agent:a-1@localhost (sent)\n'), []);
});
