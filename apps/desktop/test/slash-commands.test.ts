// carries: apps/desktop/src/renderer/slash-commands.ts
// The composer's 「/」 palette (polyforge#286 dev.30 SLASHCMD): its query, its filter (ported from pi-web
// components/ChatInput.slash-filter.test.mjs) and what a draft that is a built-in runs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { builtinCommands, builtinDraft, choiceRuns, filterCommands, groupCommands, paletteCommands, slashQuery } from '../src/renderer/slash-commands.ts';
import type { PaletteCommand } from '../src/renderer/slash-commands.ts';

const timeout = 10_000;
const names = (commands: PaletteCommand[]) => commands.map(command => command.name);
const commands: PaletteCommand[] = [
  { name: 'copy', description: 'Copy the last assistant message', source: 'builtin' } as unknown as PaletteCommand,
  { name: 'compact', description: 'Compact the context', source: 'builtin' } as unknown as PaletteCommand,
  { name: 'skill:better-writing', description: 'Polish UI product copy', source: 'skill' },
  { name: 'skill:copy-text', description: 'Copy text', source: 'skill' },
  { name: 'skill:deep-copy', description: 'Clone objects', source: 'skill' },
  { name: 'daily-brief', description: 'Prepare an assistant brief', source: 'extension' },
];

test('the palette is open while the draft is one slash word at the start of the message', { timeout }, () => {
  assert.equal(slashQuery('/'), '');
  assert.equal(slashQuery('/Skill:Po'), 'skill:po');
  for (const draft of ['', 'a/', ' /new', '/new ', '/compact 保留计划', '/a\nb', '说明 /new']) assert.equal(slashQuery(draft), null, JSON.stringify(draft));
});

test('names decide: a description match is dropped while any name matches', { timeout }, () => {
  assert.deepEqual(names(filterCommands(commands, 'copy')), ['copy', 'skill:copy-text', 'skill:deep-copy']);
});

test('a skill matches by its bare name, and by its full name with the prefix typed', { timeout }, () => {
  assert.deepEqual(names(filterCommands(commands.slice(2), 'copy')), ['skill:copy-text', 'skill:deep-copy']);
  assert.deepEqual(names(filterCommands(commands, 'skill:copy')), ['skill:copy-text']);
  assert.deepEqual(names(filterCommands(commands, 'better-writing')), ['skill:better-writing']);
});

test('descriptions are searched only when no name matches', { timeout }, () => {
  assert.deepEqual(names(filterCommands(commands, 'assistant')), ['copy', 'daily-brief']);
  assert.deepEqual(filterCommands(commands, 'nothing-like-it'), []);
});

test('an empty query lists everything by source, then name', { timeout }, () => {
  assert.deepEqual(names(filterCommands(commands, '')), ['compact', 'copy', 'daily-brief', 'skill:better-writing', 'skill:copy-text', 'skill:deep-copy']);
});

test('the palette lists the page\'s own commands first; a Harness command of the same name is the page\'s', { timeout }, () => {
  const listed = paletteCommands([{ name: 'compact', description: 'Claude\'s own', source: 'command' }, { name: 'model', source: 'command' },
    { name: 'review', source: 'command' }, { name: 'skill:pf', source: 'skill' }], { canCreate: true });
  assert.deepEqual(names(listed), ['compact', 'model', 'new', 'review', 'skill:pf']);
  assert.deepEqual(listed.slice(0, 3), builtinCommands);
  // Without a way to create a session there is no /new.
  assert.deepEqual(names(paletteCommands([], { canCreate: false })), ['compact', 'model']);
  const { groups, ordered } = groupCommands(filterCommands(listed, ''));
  assert.deepEqual(groups.map(group => [group.label, group.items.map(item => [item.index, item.command.name])]), [
    ['内置', [[0, 'compact'], [1, 'model'], [2, 'new']]], ['命令', [[3, 'review']]], ['技能', [[4, 'skill:pf']]],
  ]);
  assert.deepEqual(names(ordered), ['compact', 'model', 'new', 'review', 'skill:pf']);
});

test('a draft that is one of the page\'s commands runs it: /compact takes the rest as its instructions, /model and /new take none', { timeout }, () => {
  const available = paletteCommands([], { canCreate: true });
  assert.deepEqual(builtinDraft('/new', available), { name: 'new', argument: '' });
  assert.deepEqual(builtinDraft('  /model \n', available), { name: 'model', argument: '' });
  assert.deepEqual(builtinDraft('/compact 保留计划\n和待办', available), { name: 'compact', argument: '保留计划\n和待办' });
  for (const draft of ['/new session please', '/model opus', '/compacted', '/skill:pf', 'new', '/']) assert.equal(builtinDraft(draft, available), undefined, draft);
  assert.equal(builtinDraft('/new', paletteCommands([], { canCreate: false })), undefined);
});

// SLASHFIX B1: a session the host offers none of the Harness's commands (`unavailable`) takes no /compact either.
test('a session whose Harness commands are unavailable lists no /compact', { timeout }, () => {
  assert.deepEqual(names(paletteCommands([], { canCreate: true, canCompact: false })), ['model', 'new']);
  assert.deepEqual(names(paletteCommands([], { canCreate: false, canCompact: false })), ['model']);
});

// SLASHFIX ①: Enter runs one of the page's own only typed out; a tap runs /model and /new and writes /compact out.
test('Enter runs a page command only when the draft is that command; a tap writes /compact into the box', { timeout }, () => {
  const [compact, model, created] = builtinCommands;
  const skill: PaletteCommand = { name: 'skill:pf', source: 'skill' };
  assert.equal(choiceRuns(compact, '/', 'enter'), false);
  assert.equal(choiceRuns(compact, '/com', 'enter'), false);
  assert.equal(choiceRuns(compact, '/compact', 'enter'), true);
  assert.equal(choiceRuns(model, '/mo', 'enter'), false);
  assert.equal(choiceRuns(model, '/model', 'enter'), true);
  assert.equal(choiceRuns(compact, '/compact', 'tap'), false);
  assert.equal(choiceRuns(model, '/', 'tap'), true);
  assert.equal(choiceRuns(created, '/n', 'tap'), true);
  // Tab only writes; a Harness command is always written for the rest of the message.
  for (const command of [compact, model, created]) assert.equal(choiceRuns(command, `/${command.name}`, 'tab'), false, command.name);
  for (const how of ['tab', 'enter', 'tap'] as const) assert.equal(choiceRuns(skill, '/skill:pf', how), false, how);
});
