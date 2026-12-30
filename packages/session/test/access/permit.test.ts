import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalize, permit, presets, stepAccess, type Access, type StepAccess, type ToolAsk } from '../../src/access/index.ts';

const cwd = '/work/proj';
const session = (tool: ToolAsk, access: Access, unattended = false) => permit(tool, { access, unattended, cwd });
const step = (tool: ToolAsk, access: StepAccess) => permit(tool, { access: presets['allow-all'], step: access, unattended: true, cwd });
const run = (command: string, readOnly = false): ToolAsk => ({ kind: 'execute', command, readOnly });
const write = (...paths: string[]): ToolAsk => ({ kind: 'write', paths });

test('a read is allowed under every permission; the web only where the network is open', () => {
  for (const access of [...Object.values(presets), normalize({ files: 'read-only', network: 'off' })]) {
    assert.equal(session({ kind: 'read', paths: ['/etc/hosts'] }, access), 'allow');
    assert.equal(session({ kind: 'web' }, access), access.network === 'open' ? 'allow' : 'deny');
  }
});

test('按需确认 asks for a command and a write, not for a command that only reads', () => {
  assert.equal(session(run('make'), presets.ask), 'confirm');
  assert.equal(session(run('ls', true), presets.ask), 'allow');
  assert.equal(session(write('a.ts'), presets.ask), 'confirm');
  assert.equal(session(run('ls', true), normalize({ autonomy: 'edits' })), 'allow');
  assert.equal(session(write('a.ts'), normalize({ autonomy: 'edits' })), 'allow');
  assert.equal(session({ kind: 'unknown' }, presets['allow-all']), 'confirm');
  assert.equal(session(run(''), presets['allow-all']), 'confirm');
});

test('防误操作 lets a plain command run, asks before a push or a delete, and refuses a write outside the working directory', () => {
  assert.equal(session(run('make'), presets.guard), 'allow');
  for (const command of ['git push', 'cd app && git push origin main', 'rm -rf build']) assert.equal(session(run(command), presets.guard), 'confirm', command);
  assert.equal(session(write('src/a.ts'), presets.guard), 'allow');
  for (const path of ['../a.ts', '/etc/hosts', '/work/project/a.ts', '']) assert.equal(session(write(path), presets.guard), 'deny', path);
  assert.equal(session(write('src/a.ts', '../b.ts'), presets.guard), 'deny', 'the strictest of several paths');
  assert.equal(session({ kind: 'write' }, presets.guard), 'deny', 'no path known');
});

test('what a permission names is asked for or refused even when it only reads; nobody there to ask is a refusal', () => {
  assert.equal(session(run('ls secrets', true), normalize({ autonomy: 'ask', confirm: ['cmd:ls secrets*'] })), 'confirm');
  assert.equal(session(run('ls secrets', true), normalize({ deny: ['cmd:ls secrets*'] })), 'deny');
  assert.equal(session(run('make'), presets.ask, true), 'deny');
  assert.equal(session(run('git push'), presets.guard, true), 'deny');
  assert.equal(session(write('a.ts'), normalize({ files: 'read-only' })), 'deny');
});

test('a step goes by its own files and deny, never by the session\'s permission', () => {
  assert.equal(step(run('make'), {}), 'allow', 'network off, the default, stops no command');
  assert.equal(step(run('make'), { network: 'off' }), 'allow');
  assert.equal(step({ kind: 'web' }, {}), 'deny');
  assert.equal(step({ kind: 'web' }, { network: 'open' }), 'allow');
  assert.equal(step(run('git push origin x'), { deny: ['push'] }), 'deny');
  assert.equal(step(write('/etc/hosts'), {}), 'allow');
  assert.equal(step(write('/etc/hosts'), { files: 'workspace' }), 'deny');
  assert.equal(step(write('artifacts/plan.md'), { files: 'read-only' }), 'allow');
  assert.equal(step(write('repos/polyforge/a.ts'), { files: 'read-only' }), 'deny');
  assert.equal(step({ kind: 'unknown' }, {}), 'deny');
});

test('a step that says nothing of its files may write them, and one that says nothing of the network has none', () => {
  assert.deepEqual(stepAccess(), { autonomy: 'full', files: 'any', network: 'off', confirm: [], deny: [] });
  assert.deepEqual(stepAccess({ files: 'read-only', network: 'open', deny: ['push'] }), { autonomy: 'full', files: 'read-only', network: 'open', confirm: [], deny: ['push'] });
  assert.equal(step({ kind: 'web' }, {}), 'deny');
});
