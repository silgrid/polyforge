// carries: packages/session/src/pi-extensions/bg-tasks/index.ts packages/session/src/pi-extensions/bg-tasks/ask-question.ts packages/session/src/pi-extensions/common.ts packages/session/src/pi-extensions.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { piQuestions } from '../../pi-extensions.ts';
import bgTasks from '../bg-tasks/index.ts';
import { fakePi } from './helpers.ts';

const questions = [
  { question: 'Pick one?', header: 'Choice', options: [{ label: 'A', description: 'Alpha' }] },
  { question: 'Pick several?', multiSelect: true, options: [{ label: 'X' }, { label: 'Y' }] },
  { question: 'Custom choice?', options: [{ label: 'Z' }] },
];
async function ask(...answers: (string | undefined)[]) {
  const fake = fakePi();
  fake.answers = answers;
  bgTasks(fake.pi);
  assert.ok(!fake.tools.has('ask_question'), 'registered at load: it would clash with an operator extension of that name');
  await fake.emit('session_start', fake.ctx());
  const { signal } = new AbortController();
  const result = await fake.tools.get('ask_question')!.execute('call-1', { questions }, signal, undefined, fake.ctx());
  assert.ok(fake.cards.every(card => card.signal === signal), 'every card closes when the turn is stopped');
  return { cards: fake.cards.map(({ signal: _signal, ...card }) => card), text: result.content[0].text };
}

test('asks everything in one card, as the host reads it, and gives each question its answer', async () => {
  const asked = await ask(JSON.stringify(['A', 'X, Y', 'W']));
  assert.deepEqual(asked.cards, [{ method: 'input', title: '', placeholder: JSON.stringify({ polyforgeQuestions: questions }) }]);
  assert.deepEqual(piQuestions({ type: 'extension_ui_request', id: 'q', ...asked.cards[0] }), { type: 'extension_ui_request', id: 'q', title: '', method: 'questions', questions });
  assert.equal(asked.text, '"Pick one?" = "A"\n"Pick several?" = "X, Y"\n"Custom choice?" = "W"');
});

test('dismissed, no question has an answer', async () => {
  const asked = await ask(undefined);
  assert.equal(asked.cards.length, 1);
  assert.equal(asked.text, 'The user did not answer.');
});

test('a ticket butler has no question tool', async t => {
  process.env.PF_ACTOR = 'butler';
  t.after(() => { delete process.env.PF_ACTOR; });
  const fake = fakePi();
  bgTasks(fake.pi);
  await fake.emit('session_start', fake.ctx());
  assert.deepEqual([...fake.tools.keys()], ['bg_run', 'bg_status', 'bg_output', 'bg_stop']);
});
