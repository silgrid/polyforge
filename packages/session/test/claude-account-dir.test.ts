// carries: packages/session/src/claude-account.ts packages/session/src/harness/account/saved.ts
// The config directory of a further Claude Code account: a login of its own, and the default directory's work.
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { claudeAccount, createClaudeAccountDir } from '../src/claude-account.ts';
import { saveAccounts } from '../src/harness/account/saved.ts';
import { claudeHome } from './fixtures/claude-home.ts';

const linked = (path: string) => lstatSync(path).isSymbolicLink();

test('every account finds a session in the one history, and what the default directory held is as it was', t => {
  const { state, claude } = claudeHome(t);
  mkdirSync(join(claude, 'projects', '-work'), { recursive: true });
  mkdirSync(join(claude, 'skills', 'mine'), { recursive: true });
  writeFileSync(join(claude, 'projects', '-work', 'first.jsonl'), 'one\n');
  writeFileSync(join(claude, 'skills', 'mine', 'SKILL.md'), 'mine');
  writeFileSync(join(claude, 'CLAUDE.md'), 'rules');
  writeFileSync(join(claude, '.credentials.json'), 'the default login');
  const dirs = ['a', 'b'].map(id => {
    createClaudeAccountDir(state, id);
    saveAccounts(state, 'claude', { names: { a: 'A', b: 'B' }, picked: id });
    return claudeAccount(state).env.CLAUDE_CONFIG_DIR!;
  });
  assert.deepEqual(dirs, ['a', 'b'].map(id => join(state, 'claude-accounts', id, '.claude')));
  writeFileSync(join(dirs[0]!, 'projects', '-work', 'first.jsonl'), 'one\ntwo\n');
  assert.equal(readFileSync(join(dirs[1]!, 'projects', '-work', 'first.jsonl'), 'utf8'), 'one\ntwo\n');
  assert.equal(statSync(join(dirs[1]!, 'projects', '-work', 'first.jsonl')).ino, statSync(join(claude, 'projects', '-work', 'first.jsonl')).ino);
  for (const dir of dirs) {
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(readFileSync(join(dir, 'skills', 'mine', 'SKILL.md'), 'utf8'), 'mine');
    assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), 'rules');
    for (const own of ['.credentials.json', '.claude.json']) assert.equal(existsSync(join(dir, own)), false, own);
  }
  assert.equal(linked(join(claude, 'projects')), false);
  assert.equal(readFileSync(join(claude, '.credentials.json'), 'utf8'), 'the default login');
});

test('the settings are one file, though the default directory has none yet, and the login\'s own files never are', t => {
  const { state, claude } = claudeHome(t);
  createClaudeAccountDir(state, 'a');
  const dir = join(state, 'claude-accounts', 'a', '.claude');
  for (const name of readdirSync(dir)) assert.ok(linked(join(dir, name)), name);
  assert.deepEqual(readdirSync(dir).sort(), ['AGENTS.md', 'CLAUDE.md', 'agent-memory', 'agents', 'commands', 'file-history', 'output-styles',
    'plans', 'plugins', 'projects', 'rules', 'settings.json', 'skills', 'tasks', 'workflows']);
  writeFileSync(join(dir, 'settings.json'), '{"model":"opus"}');
  assert.equal(readFileSync(join(claude, 'settings.json'), 'utf8'), '{"model":"opus"}');
  assert.ok(linked(join(dir, 'settings.json')));
});

test('a host that never ran Claude Code gets its default directory with the first account', t => {
  const { root, state } = claudeHome(t);
  process.env.HOME = join(root, 'new');
  createClaudeAccountDir(state, 'a');
  assert.ok(statSync(join(root, 'new', '.claude', 'projects')).isDirectory());
});
