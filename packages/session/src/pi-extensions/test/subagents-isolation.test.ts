// carries: packages/session/src/pi-extensions/subagents/{runtime,index,resume,worktree,input}.ts packages/session/src/pi-extensions/test/fixtures/fake-pi-rpc.mjs
// SA4 of Pi subagent v2: Agent{isolation: "worktree"} and Agent{input_files} with a fake `pi`, the fake Pi RPC peer (its
// `sa4:` scripts) behind the real guard, and temporary git repositories. No Pi needed.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { PiContext, ToolResult } from '../common.ts';
import { registerSubagents } from '../subagents/index.ts';
import { SUBAGENT_ENTRY_TYPE, SUBAGENT_NOTIFICATION_TYPE, parseAgentParams } from '../subagents/runtime.ts';
import { WORKTREES_DIR } from '../subagents/worktree.ts';
import { later } from '../../../../../test/fixtures/teardown.ts';
import { fakePi, pollUntil } from './helpers.ts';
import { gitIn, workstation } from './isolation-helpers.ts';

type Context = { after(fn: () => unknown): void };
const fakeChild = fileURLToPath(new URL('./fixtures/fake-pi-rpc.mjs', import.meta.url));

async function setup(t: Context) {
  const { root, repo, head } = await workstation(t);
  const data = await mkdtemp(join(tmpdir(), 'pf-subagents-sa4-'));
  const fake = fakePi();
  const agents = registerSubagents(fake.pi, {
    root: data, workspaceRoot: root, invocation: { command: process.execPath, args: [fakeChild] }, graceMs: 2_000, wakePollMs: 10, hostEnv: {},
  })!;
  const ctx = fake.ctx('session-1', join(repo, 'src'));
  later(t, () => rm(data, { recursive: true, force: true }));
  later(t, async () => {
    await fake.emit('session_shutdown', ctx);
    await agents.settled();
  });
  await fake.emit('session_start', ctx);
  let calls = 0;
  // In the foreground unless the test asks for the background.
  const call = (params: Record<string, unknown>, at: PiContext = ctx) =>
    fake.tools.get('Agent')!.execute(`tool-${++calls}`, { run_in_background: false, ...params }, undefined, undefined, at);
  const agentDir = (agentId: string) => join(data, 'subagents', 'session-1', agentId);
  const prompts = (agentId: string) => readFileSync(join(agentDir(agentId), 'commands.jsonl'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line)).filter(command => command.type === 'prompt').map(command => command.message as string);
  return { root, repo, head, data, fake, agents, ctx, call, agentDir, prompts };
}

const textOf = (result: ToolResult) => result.content.map(part => part.text).join('\n');
const detailsOf = (result: ToolResult) => result.details as any;

test('Agent parameters: isolation is "worktree", "none" or absent; input_files a short list; neither goes with resume', () => {
  assert.deepEqual(parseAgentParams({ description: 'd', prompt: 'p', isolation: 'worktree', input_files: ['a.md'] }),
    { description: 'd', prompt: 'p', isolation: 'worktree', input_files: ['a.md'] });
  assert.deepEqual(parseAgentParams({ description: 'd', prompt: 'p', isolation: 'none' }), { description: 'd', prompt: 'p', isolation: 'none' });
  assert.throws(() => parseAgentParams({ description: 'd', prompt: 'p', isolation: 'container' }), /isolation must be "worktree" or "none"/);
  assert.throws(() => parseAgentParams({ description: 'd', prompt: 'p', input_files: 'a.md' }), /list of file paths/);
  assert.throws(() => parseAgentParams({ description: 'd', prompt: 'p', resume: 'x1', isolation: 'worktree' }), /resume continues in the agent's own worktree.*isolation/);
  assert.throws(() => parseAgentParams({ description: 'd', prompt: 'p', resume: 'x1', input_files: ['a.md'] }), /input_files/);
});

test('the schema offers isolation and input_files', async t => {
  const { fake } = await setup(t);
  const schema = fake.tools.get('Agent')!.parameters as any;
  assert.deepEqual(schema.properties.isolation.enum, ['worktree', 'none']);
  assert.equal(schema.properties.input_files.type, 'array');
  assert.equal(schema.properties.input_files.maxItems, 8);
  assert.match(fake.tools.get('Agent')!.description, /isolation: "worktree"/);
});

test('an isolated agent edits only its worktree; the parent checkout stays untouched; the kept worktree is reported', async t => {
  const { root, repo, head, call, agentDir, prompts, fake } = await setup(t);
  const result = await call({ description: 'edit', prompt: 'sa4:write child.txt hello from the child', isolation: 'worktree' });
  const details = detailsOf(result);
  const { agentId } = details;
  const argv = JSON.parse(readFileSync(join(agentDir(agentId), 'argv.json'), 'utf8')) as string[];
  for (const flag of ['--no-extensions', '--no-skills', '--no-prompt-templates', '--no-mcp', '--no-approve', '--offline']) {
    assert.ok(argv.includes(flag), flag);
  }
  assert.equal(argv.includes('--no-context-files'), false);
  const path = join(root, WORKTREES_DIR, `repo-${agentId.replace(/-/g, '').slice(0, 8)}`);
  // The child ran in the worktree's copy of the parent's cwd (repo/src).
  assert.match(textOf(result), new RegExp(`^wrote child\\.txt in ${path}/src`));
  assert.equal(readFileSync(join(path, 'src', 'child.txt'), 'utf8'), 'hello from the child\n');
  assert.equal(existsSync(join(repo, 'src', 'child.txt')), false);
  assert.equal(gitIn(repo, 'status', '--porcelain'), '');
  assert.equal(gitIn(repo, 'rev-parse', 'HEAD'), head);
  // Result, details, record and entry name the branch, the path and what changed.
  assert.match(textOf(result), /Its git worktree was kept: .*\(branch polyforge\/agent-[0-9a-f]{8}, from [0-9a-f]{12}\)/);
  assert.match(textOf(result), /Changes: 1 untracked file\./);
  assert.match(textOf(result), /untracked: src\/child\.txt/);
  assert.deepEqual({ ...details.worktree, changes: undefined }, {
    repo, path, branch: `polyforge/agent-${agentId.replace(/-/g, '').slice(0, 8)}`, base: head, cwd: join(path, 'src'), state: 'kept', changes: undefined,
  });
  assert.equal(details.worktree.changes.untracked, 1);
  const record = JSON.parse(readFileSync(join(agentDir(agentId), 'agent.json'), 'utf8'));
  assert.equal(record.worktree.state, 'kept');
  const entries = fake.entriesOf(SUBAGENT_ENTRY_TYPE).filter(entry => entry.agentId === agentId);
  assert.deepEqual(entries.map(entry => [entry.status, entry.worktree?.state]), [['running', 'active'], ['completed', 'kept']]);
  // The child's first prompt says where it works.
  const [prompt] = prompts(agentId);
  assert.match(prompt, new RegExp(`^You work in an isolated git worktree of ${repo}: ${path}, on branch`));
  assert.match(prompt, /never edit .* itself/);
  assert.match(prompt, /\n\nsa4:write child\.txt hello from the child$/);
});

test('an isolated agent that changed nothing leaves no worktree and no branch', async t => {
  const { root, repo, call } = await setup(t);
  const result = await call({ description: 'look', prompt: 'sa4:look', isolation: 'worktree', subagent_type: 'explore' });
  assert.match(textOf(result), new RegExp(`^cwd=${root}/${WORKTREES_DIR}/repo-[0-9a-f]{8}/src`));
  assert.match(textOf(result), /had no changes and was removed with its branch polyforge\/agent-/);
  assert.equal(detailsOf(result).worktree.state, 'removed');
  assert.equal(gitIn(repo, 'branch', '--list', 'polyforge/*'), '');
  assert.equal(gitIn(repo, 'worktree', 'list').split('\n').length, 1);
});

test('a background isolated agent says where it works when it starts and what it kept when it ends', async t => {
  const { call, fake } = await setup(t);
  const started = await call({ description: 'bg', prompt: 'sa4:write bg.txt x', isolation: 'worktree', run_in_background: true });
  assert.match(textOf(started), /Isolated in a git worktree: .*\(branch polyforge\/agent-/);
  assert.equal(detailsOf(started).worktree.state, 'active');
  await pollUntil(() => fake.messages.some(item => item.message.customType === SUBAGENT_NOTIFICATION_TYPE), 'the notification');
  const note = fake.messages.find(item => item.message.customType === SUBAGENT_NOTIFICATION_TYPE)!.message.content;
  assert.match(note, /Its git worktree was kept: /);
  assert.match(note, /untracked: src\/bg\.txt/);
});

test('isolation is refused before any agent starts when the cwd is no git checkout or has tracked changes', async t => {
  const { repo, call, ctx, fake, data } = await setup(t);
  writeFileSync(join(repo, 'README.md'), 'dirty\n');
  await assert.rejects(call({ description: 'd', prompt: 'sa4:look', isolation: 'worktree' }), /uncommitted changes to tracked files \(README\.md\)/);
  gitIn(repo, 'checkout', '--', 'README.md');
  const plain = await mkdtemp(join(tmpdir(), 'pf-plain-'));
  later(t, () => rm(plain, { recursive: true, force: true }));
  await assert.rejects(call({ description: 'd', prompt: 'sa4:look', isolation: 'worktree' }, { ...ctx, cwd: plain }), /not inside a git checkout/);
  assert.equal(fake.entriesOf(SUBAGENT_ENTRY_TYPE).length, 0);
  assert.equal(existsSync(join(data, 'subagents', 'session-1')), false);
  assert.equal(gitIn(repo, 'branch', '--list', 'polyforge/*'), '');
});

test('the subagent limit holds across parallel isolated calls (counted again after git), and a refused call takes its worktree back', async t => {
  const { call, data, repo } = await setup(t);
  writeFileSync(join(data, 'settings.json'), JSON.stringify({ subagents: { limit: 1 } }));
  // Both pass the first count (nothing runs yet), both make a worktree; the second to finish git is refused.
  const outcomes = await Promise.allSettled([
    call({ description: 'a', prompt: 'sa4:hold 300', isolation: 'worktree' }),
    call({ description: 'b', prompt: 'sa4:hold 300', isolation: 'worktree' }),
  ]);
  assert.deepEqual(outcomes.map(outcome => outcome.status).sort(), ['fulfilled', 'rejected']);
  assert.match(String((outcomes.find(outcome => outcome.status === 'rejected') as PromiseRejectedResult).reason), /limit 1/);
  // The run changed nothing (its worktree went at its end) and the refused call's worktree was taken back.
  assert.equal(gitIn(repo, 'branch', '--list', 'polyforge/*'), '');
  assert.equal(gitIn(repo, 'worktree', 'list').split('\n').length, 1);
  // A plain call past the limit is refused before any worktree is made.
  const holding = await call({ description: 'hold', prompt: 'sa4:hold 1500', run_in_background: true });
  assert.ok(detailsOf(holding).agentId);
  await assert.rejects(call({ description: 'd', prompt: 'sa4:look', isolation: 'worktree' }), /limit 1/);
  assert.equal(gitIn(repo, 'branch', '--list', 'polyforge/*'), '');
});

test('a resumed isolated agent continues in its worktree; a removed worktree cannot be resumed', async t => {
  const { repo, call } = await setup(t);
  const first = await call({ description: 'edit', prompt: 'sa4:write one.txt 1', isolation: 'worktree' });
  const { agentId, worktree } = detailsOf(first);
  const again = await call({ description: 'more', prompt: 'sa4:write two.txt 2', resume: agentId });
  assert.match(textOf(again), new RegExp(`^wrote two\\.txt in ${worktree.cwd}`));
  assert.equal(readFileSync(join(worktree.path, 'src', 'two.txt'), 'utf8'), '2\n');
  assert.equal(existsSync(join(repo, 'src', 'two.txt')), false);
  assert.equal(detailsOf(again).worktree.path, worktree.path);
  assert.match(textOf(again), /Changes: 2 untracked files\./);

  // The owner removed it (the host's route does this with removeWorktree).
  gitIn(repo, 'worktree', 'remove', '--force', worktree.path);
  await assert.rejects(call({ description: 'again', prompt: 'sa4:look', resume: agentId }), /its worktree .* was removed; start a new agent/);
});

test('input_files are read from the parent cwd and put in front of the prompt; bad files refuse the call', async t => {
  const { repo, call, prompts } = await setup(t);
  writeFileSync(join(repo, 'src', 'notes.md'), '# Notes\nuse tabs\n');
  const result = await call({ description: 'read', prompt: 'sa4:look', input_files: ['notes.md', 'a.txt'] });
  const [prompt] = prompts(detailsOf(result).agentId);
  assert.equal(prompt, 'The parent session attached these files (from its directory) for you:\n<documents>\n'
    + '<document path="notes.md">\n# Notes\nuse tabs\n\n</document>\n\n<document path="a.txt">\na\n\n</document>\n</documents>\n\nsa4:look');
  writeFileSync(join(repo, 'src', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]));
  await assert.rejects(call({ description: 'd', prompt: 'sa4:look', input_files: ['logo.png'] }), /binary files are refused\): logo\.png/);
  await assert.rejects(call({ description: 'd', prompt: 'sa4:look', input_files: ['../../../etc/passwd'] }), /outside the session's directory|does not exist/);
  // With isolation the files still come from the parent's directory, before the isolation note.
  const both = await call({ description: 'both', prompt: 'sa4:look', input_files: ['notes.md'], isolation: 'worktree' });
  const [isolated] = prompts(detailsOf(both).agentId);
  assert.match(isolated, /^You work in an isolated git worktree[\s\S]*<document path="notes\.md">[\s\S]*\n\nsa4:look$/);
});

test('a custom type with `isolation: worktree` isolates by default; an explicit isolation argument wins either way', async t => {
  const { root, repo, data, call } = await setup(t);
  mkdirSync(join(data, 'agents'), { recursive: true });
  const type = (name: string, extra: string) => writeFileSync(join(data, 'agents', `${name}.md`),
    `---\nname: ${name}\ndescription: ${name} type\npi-tools: read, write, bash\n${extra}---\nDo what you are told.\n`);
  type('isolated-writer', 'isolation: worktree\n');
  type('plain-writer', '');
  const worktrees = join(root, WORKTREES_DIR);

  // The type's default: the child writes in a new worktree, the parent checkout is untouched.
  const byType = await call({ description: 'type default', prompt: 'sa4:write t1.txt one', subagent_type: 'isolated-writer' });
  assert.equal(detailsOf(byType).worktree.state, 'kept');
  assert.ok(detailsOf(byType).worktree.path.startsWith(`${worktrees}/`));
  assert.equal(readFileSync(join(detailsOf(byType).worktree.cwd, 't1.txt'), 'utf8'), 'one\n');
  assert.equal(existsSync(join(repo, 'src', 't1.txt')), false);

  // Explicit `none` beats the type: the child runs in the parent's directory, no worktree.
  const optedOut = await call({ description: 'no isolation', prompt: 'sa4:write t2.txt two', subagent_type: 'isolated-writer', isolation: 'none' });
  assert.equal(detailsOf(optedOut).worktree, undefined);
  assert.equal(readFileSync(join(repo, 'src', 't2.txt'), 'utf8'), 'two\n');

  // A type without the key does not isolate; an explicit `worktree` isolates it.
  gitIn(repo, 'add', 'src/t2.txt');
  gitIn(repo, 'commit', '-qm', 't2');
  const plain = await call({ description: 'plain', prompt: 'sa4:look', subagent_type: 'plain-writer' });
  assert.equal(detailsOf(plain).worktree, undefined);
  const forced = await call({ description: 'forced', prompt: 'sa4:write t3.txt three', subagent_type: 'plain-writer', isolation: 'worktree' });
  assert.equal(detailsOf(forced).worktree.state, 'kept');
  assert.equal(existsSync(join(repo, 'src', 't3.txt')), false);

  // A type's isolation never moves a resume: an agent that ran in place continues in place.
  const resumed = await call({ description: 'resume', prompt: 'sa4:look', resume: detailsOf(optedOut).agentId });
  assert.equal(detailsOf(resumed).worktree, undefined);
  assert.match(textOf(resumed), new RegExp(`^cwd=${repo}/src`));
});
