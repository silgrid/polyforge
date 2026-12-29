import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  codexAnswer, codexApproval, codexCommand, codexCommandAsk, codexDecision, codexFileAsk, codexMcpAsk, normalize, presets,
  type Access, type CodexGuard, type StepAccess,
} from '../../src/access/index.ts';
import type { CodexFileChange, CodexItem } from '../../src/codex-rpc.ts';

const cwd = '/work/proj';
const session = (access: Access, unattended = false): CodexGuard => ({ access, unattended, cwd });
const step = (access: StepAccess): CodexGuard => ({ access: presets['allow-all'], step: access, unattended: true, cwd });

const command = (written: string, type = 'unknown', shown = `/bin/bash -lc '${written}'`) => ({ method: codexCommandAsk,
  params: { kind: 'command', itemId: 'exec-1', command: shown, commandActions: [{ type, command: written }] } });
const file = { method: codexFileAsk, params: { itemId: 'exec-1', reason: null, grantRoot: null } };
const change = (path: string, kind: CodexFileChange['kind'] = { type: 'update', move_path: null }) => ({ path, kind, diff: '' });
const patch = (...changes: CodexFileChange[]): CodexItem => ({ type: 'fileChange', id: 'exec-1', changes });
const mcp = { method: codexMcpAsk, params: { serverName: 'probe', mode: 'form', message: 'Allow?', _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'echo' } } };

test('the user reviews every approval; Codex asks before each action unless nothing is limited', () => {
  const policy = (guard: CodexGuard) => {
    const { approvalPolicy, approvalsReviewer } = codexApproval(guard);
    assert.equal(approvalsReviewer, 'user');
    return approvalPolicy;
  };
  assert.equal(policy(session(presets['allow-all'])), 'on-request');
  assert.equal(policy(session(normalize({ network: 'off' }))), 'on-request');
  for (const access of [presets.ask, presets.guard, normalize({ files: 'read-only' }), normalize({ deny: ['push'] })]) assert.equal(policy(session(access)), 'untrusted');
  assert.equal(policy(step({})), 'on-request');
  assert.equal(policy(step({ network: 'off', files: 'any', deny: [] })), 'on-request');
  assert.equal(policy(step({ files: 'read-only' })), 'untrusted');
  assert.equal(policy(step({ deny: ['push'] })), 'untrusted');
  assert.equal(policy('task'), 'untrusted');
});

test('with nothing limited, whatever Codex still asks is allowed', () => {
  for (const guard of [session(presets['allow-all']), step({ network: 'off' })]) {
    for (const request of [command('git push'), file, mcp]) assert.equal(codexDecision(request, undefined, guard), 'allow', request.method);
  }
});

test('the command is read as the model wrote it, out of the shell Codex wraps it in', () => {
  for (const [shown, written] of [
    ['/bin/bash -lc ls', 'ls'],
    ["/bin/bash -lc 'cat a > b'", 'cat a > b'],
    [`/bin/zsh -c "echo 'it' \\"\\$HOME\\""`, `echo 'it' "$HOME"`],
    ["/bin/bash -lc 'a'\\''b'", "a'b"],
    ['git push origin main', 'git push origin main'],
  ] as const) assert.equal(codexCommand(shown), written, shown);
});

test('按需确认: looking around is not asked about; whatever else runs or writes is', () => {
  const guard = session(presets.ask);
  const decide = (written: string, type: string) => codexDecision(command(written, type), undefined, guard);
  for (const [written, type] of [['ls', 'listFiles'], ['cat a | head -5', 'read'], ['cd src && rg foo | sort | wc -l', 'search'],
    ['sed -n 1,5p a', 'read'], ['find . -name x -type f', 'listFiles']] as const) assert.equal(decide(written, type), 'allow', written);
  for (const written of ['make', 'cat a > b', 'git push']) assert.equal(decide(written, 'unknown'), 'confirm', written);
  for (const [written, type] of [['ls | xargs rm', 'listFiles'], ['find . -delete', 'listFiles'], ['cat a | tee b', 'read'],
    ['cat a | sort -o b', 'read'], ['cat a | sort -uo b', 'read'], ['rg --pre ./x foo .', 'search'], ['rg --hostname-bin=./x foo .', 'search'], ['grep -r x . | uniq - out.txt', 'search']] as const) assert.equal(decide(written, type), 'confirm', `${written}: Codex calls it ${type}`);
  assert.equal(codexDecision(file, patch(change('/work/proj/a.ts')), guard), 'confirm');
  assert.equal(codexDecision(mcp, undefined, guard), 'confirm');
  assert.equal(codexDecision(command('make'), undefined, session(presets.ask, true)), 'deny');
});

test('防误操作: a push or a delete is asked about, also where a pipe hides it from Codex\'s classes', () => {
  const guard = session(presets.guard);
  assert.equal(codexDecision(command('make'), undefined, guard), 'allow');
  assert.equal(codexDecision(command('cd . && git push nowhere'), undefined, guard), 'confirm');
  assert.equal(codexDecision(command('rm -rf build'), undefined, guard), 'confirm');
  assert.equal(codexDecision(command('ls && git push', 'listFiles'), undefined, guard), 'confirm');
  assert.equal(codexDecision(mcp, undefined, guard), 'allow');
});

test('a change is judged by every file it touches, both ends of a rename included', () => {
  const guard = session(presets.guard);
  const inside = change('/work/proj/a.ts', { type: 'add' });
  assert.equal(codexDecision(file, patch(inside), guard), 'allow');
  assert.equal(codexDecision(file, patch(inside, change('/work/other/b.ts', { type: 'delete' })), guard), 'deny');
  assert.equal(codexDecision(file, patch(change('/work/proj/a.ts', { type: 'update', move_path: '/tmp/a.ts' })), guard), 'deny');
  assert.equal(codexDecision(file, patch(change('/tmp/a.ts', { type: 'update', move_path: '/work/proj/a.ts' })), guard), 'deny');
  assert.equal(codexDecision(file, undefined, guard), 'deny', 'a change whose files are not known');
});

test('a step is answered by its own limits, and its network: off stops no command', () => {
  const guard = step({ network: 'off', files: 'read-only', deny: ['push'] });
  assert.equal(codexDecision(command('npm test'), undefined, guard), 'allow');
  assert.equal(codexDecision(command('git push origin x'), undefined, guard), 'deny');
  assert.equal(codexDecision(file, patch(change('/work/proj/repos/x/a.ts')), guard), 'deny');
  assert.equal(codexDecision(file, patch(change('/work/proj/artifacts/a.md')), guard), 'allow');
  assert.equal(codexDecision(mcp, undefined, guard), 'allow');
});

test('a task runs commands, and changes no file and calls no MCP tool', () => {
  assert.equal(codexDecision(command('git push'), undefined, 'task'), 'allow');
  assert.equal(codexDecision(file, patch(change('/work/proj/a.ts')), 'task'), 'deny');
  assert.equal(codexDecision(mcp, undefined, 'task'), 'deny');
});

test('a form an MCP server puts up itself is declined: no page shows it', () => {
  const form = { method: codexMcpAsk, params: { serverName: 'probe', mode: 'form', message: 'Your name?', _meta: null } };
  for (const guard of [session(presets['allow-all']), session(presets.ask)]) assert.equal(codexDecision(form, undefined, guard), 'deny');
});

test('each kind of request takes its own answer', () => {
  for (const method of [codexCommandAsk, codexFileAsk]) {
    assert.deepEqual((['allow', 'deny', 'session'] as const).map(choice => codexAnswer(method, choice)),
      [{ decision: 'accept' }, { decision: 'decline' }, { decision: 'acceptForSession' }]);
  }
  assert.deepEqual(codexAnswer(codexMcpAsk, 'allow'), { action: 'accept', content: {}, _meta: null });
  assert.deepEqual(codexAnswer(codexMcpAsk, 'deny'), { action: 'decline', content: null, _meta: null });
});
