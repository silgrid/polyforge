// carries: packages/session/src/codex-account.ts packages/session/src/harness/account/saved.ts packages/session/src/harness/account/codex.ts
import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { codexAccount, createCodexAccountDir, markCodexLogin } from '../src/codex-account.ts';
import { accountProviders, createHarnessAccounts } from '../src/harness/account/index.ts';
import { saveAccounts } from '../src/harness/account/saved.ts';
import { later } from '../../../test/fixtures/teardown.ts';
import { claudeHome } from './fixtures/claude-home.ts';

const dirs = ['agents', 'archived_sessions', 'memories', 'plugins', 'prompts', 'rules', 'sessions', 'shell_snapshots', 'skills', 'thread-writer-locks'];
const files = ['AGENTS.md', 'AGENTS.override.md', 'config.toml', 'history.jsonl', 'hooks.json', 'session_index.jsonl'];
const shared = [...dirs, ...files].sort();
const linked = (path: string) => lstatSync(path).isSymbolicLink();

test('every account finds the one history, settings, rules and skills but not another\'s login, and ~/.codex is as it was', t => {
  const { home, state } = claudeHome(t);
  const main = join(home, '.codex');
  const held = { 'sessions/first.jsonl': 'one', 'skills/mine.md': 'skill', 'rules/default.rules': 'rule', 'config.toml': 'model = "a"\n', 'AGENTS.md': 'rules',
    'auth.json': 'the default login', 'auth.lock': '', '.credentials.json': 'the default MCP logins', 'state_5.sqlite': 'rows' };
  for (const name of ['sessions', 'skills', 'rules']) mkdirSync(join(main, name), { recursive: true });
  for (const [name, text] of Object.entries(held)) writeFileSync(join(main, name), text);
  const own = ['a', 'b'].map(id => {
    createCodexAccountDir(id);
    saveAccounts(state, 'codex', { names: { a: 'A', b: 'B' }, picked: id });
    const { env, home } = codexAccount(state);
    assert.deepEqual(env, { CODEX_HOME: home, CODEX_SQLITE_HOME: main });
    return home;
  });
  assert.deepEqual(own, ['a', 'b'].map(id => join(main, `polyforge-${id}`)));
  for (const dir of own) {
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(dir).sort(), shared, 'neither a login nor a database');
    for (const name of shared) assert.ok(linked(join(dir, name)), name);
  }
  for (const [name, text] of Object.entries(held)) assert.equal(readFileSync(join(main, name), 'utf8'), text, name);
  for (const name of [...Object.keys(held), ...dirs]) assert.equal(linked(join(main, name)), false, name);
  for (const name of ['sessions/second.jsonl', 'config.toml', 'AGENTS.md', 'skills/other.md', 'rules/other.rules']) {
    writeFileSync(join(own[0]!, name), `${name} of a`);
    for (const dir of [main, own[1]!]) assert.equal(readFileSync(join(dir, name), 'utf8'), `${name} of a`);
  }
});

test('on a host whose Codex never ran, what an account writes first is ~/.codex\'s', t => {
  const { home } = claudeHome(t);
  createCodexAccountDir('a');
  const main = join(home, '.codex'), own = join(main, 'polyforge-a');
  assert.deepEqual(readdirSync(main).sort(), [...dirs, 'polyforge-a'].sort());
  for (const name of files) {
    writeFileSync(join(own, name), name);
    assert.equal(readFileSync(join(main, name), 'utf8'), name);
  }
  for (const name of shared) assert.ok(linked(join(own, name)), name);
});

test('the random mark an older host kept as the account picked reads as the default account, which is the one in use', async t => {
  const { home, state } = claudeHome(t);
  saveAccounts(state, 'codex', { names: {}, picked: '0b1c-a-random-mark' });
  assert.deepEqual([codexAccount(state).home, codexAccount(state).env], [join(home, '.codex'), {}]);
  const accounts = createHarnessAccounts(accountProviders(() => undefined, state), () => true);
  later(t, () => accounts.close());
  const [only] = (await accounts.list('codex')).accounts;
  assert.deepEqual([only!.id, only!.name, only!.inUse, only!.can], ['default', '默认账号', true, ['rename']]);
});

test('an account signed in to again is told from its former login, also after another was used between', t => {
  const { state } = claudeHome(t);
  const key = (picked: string) => {
    const { names, marks } = JSON.parse(readFileSync(join(state, 'harness-accounts.json'), 'utf8')).codex;
    saveAccounts(state, 'codex', { names, marks, picked });
    return codexAccount(state).key;
  };
  saveAccounts(state, 'codex', { names: { b: 'B' } });
  const [a, b] = [key('default'), key('b')];
  assert.notEqual(a, b);
  markCodexLogin(state, 'default');
  assert.equal(codexAccount(state).key, b, 'the account in use is not disturbed by a sign-in to another');
  assert.notEqual(key('default'), a);
});
