// carries: packages/session/src/agy-account.ts packages/session/src/harness/account/saved.ts
// The directory of a further Antigravity account: a login of its own, and the default directory's conversations.
import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { agyAccount, createAgyAccountDir } from '../src/agy-account.ts';
import { saveAccounts } from '../src/harness/account/saved.ts';
import { claudeHome } from './fixtures/claude-home.ts';

const shared = ['brain', 'conversation_summaries.db', 'conversations', 'settings.json'];
const linked = (path: string) => lstatSync(path).isSymbolicLink();

test('every account finds the one set of conversations and settings but not another\'s login, and the default directory is as it was', t => {
  const { home, state } = claudeHome(t);
  const main = join(home, '.gemini', 'antigravity-cli');
  const held = { 'conversations/first.pb': 'one', 'brain/note.md': 'note', 'conversation_summaries.db': 'summaries', 'settings.json': '{}',
    'antigravity-oauth-token': 'the default login' };
  for (const name of ['conversations', 'brain']) mkdirSync(join(main, name), { recursive: true });
  for (const [name, text] of Object.entries(held)) writeFileSync(join(main, name), text);
  const dirs = ['a', 'b'].map(id => {
    createAgyAccountDir(id);
    saveAccounts(state, 'antigravity', { names: { a: 'A', b: 'B' }, picked: id });
    const [option, name] = agyAccount(state).args;
    assert.equal(option, '--app_data_dir');
    return join(home, '.gemini', name!);
  });
  assert.deepEqual(dirs, ['a', 'b'].map(id => join(home, '.gemini', `polyforge-${id}`)));
  for (const dir of dirs) {
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(dir).sort(), shared, 'no login');
    for (const name of shared) assert.ok(linked(join(dir, name)), name);
  }
  for (const [name, text] of Object.entries(held)) assert.equal(readFileSync(join(main, name), 'utf8'), text, name);
  for (const name of shared) assert.equal(linked(join(main, name)), false, name);
  writeFileSync(join(dirs[0]!, 'conversations', 'second.pb'), 'two');
  assert.equal(readFileSync(join(dirs[1]!, 'conversations', 'second.pb'), 'utf8'), 'two');
});

test('on a host whose Antigravity never ran, what an account writes first is the default directory\'s', t => {
  const { home } = claudeHome(t);
  createAgyAccountDir('a');
  const main = join(home, '.gemini', 'antigravity-cli'), own = join(home, '.gemini', 'polyforge-a');
  assert.deepEqual(readdirSync(main).sort(), ['brain', 'conversations']);
  for (const name of ['conversation_summaries.db', 'settings.json', 'conversations/first.pb']) {
    writeFileSync(join(own, name), name);
    assert.equal(readFileSync(join(main, name), 'utf8'), name);
  }
  for (const name of shared) assert.ok(linked(join(own, name)), name);
});
