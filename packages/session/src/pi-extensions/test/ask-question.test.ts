// carries: packages/session/src/pi-extensions/bg-tasks/{index,ask-question}.ts packages/session/src/pi-extensions/common.ts
// The question tool with a fake `pi` and a user whose answers are given ahead. No Pi needed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import bgTasks from '../bg-tasks/index.ts';
import { fakePi } from './helpers.ts';

const questions = [
  { question: 'Pick one?', header: 'Choice', options: [{ label: 'A', description: 'Alpha' }] },
  { question: 'Pick several?', multiSelect: true, options: [{ label: 'X' }, { label: 'Y' }] },
  { question: 'Custom choice?', options: [{ label: 'Z' }] },
];
// The cards Claude Code's AskUserQuestion shows for the same questions (adapters/fixtures/harness-parity.claude.json).
const cards = [
  { method: 'select', title: 'Choice: Pick one?', options: ['A — Alpha', '其他…'] },
  { method: 'input', title: 'Pick several?\nX\nY', placeholder: '可选多项，用逗号分隔' },
  { method: 'select', title: 'Custom choice?', options: ['Z', '其他…'] },
  { method: 'input', title: 'Custom choice?', placeholder: '输入你的回答' },
];

/** Asks the three questions in a session whose user gives `answers`; undefined dismisses a card. */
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

test("asks with the cards Claude's questions show", async () => {
  const asked = await ask('A — Alpha', 'X， Y', '其他…', ' W ');
  assert.deepEqual(asked.cards, cards);
  assert.equal(asked.text, '"Pick one?" = "A"\n"Pick several?" = "X, Y"\n"Custom choice?" = "W"');
});

test('a dismissed question keeps the earlier answers', async () => {
  const asked = await ask('A — Alpha', undefined);
  assert.deepEqual(asked.cards, cards.slice(0, 2));
  assert.equal(asked.text, '"Pick one?" = "A"\nThe user did not answer "Pick several?".');
});

test('a ticket butler has no question tool', async t => {
  process.env.PF_ACTOR = 'butler';
  t.after(() => { delete process.env.PF_ACTOR; });
  const fake = fakePi();
  bgTasks(fake.pi);
  await fake.emit('session_start', fake.ctx());
  assert.deepEqual([...fake.tools.keys()], ['bg_run', 'bg_status', 'bg_output', 'bg_stop']);
});
