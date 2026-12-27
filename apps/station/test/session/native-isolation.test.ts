// carries: packages/session/src/pi-extensions/subagents/* packages/session/src/pi-extensions/common.ts
// Isolated sub-agents with a real Pi (real-pi.ts), which gets PF_STATION_WORKSPACES as the host's Pi does. Covers
// Agent{isolation: "worktree"} (the child runs and edits in its worktree, on its branch; the parent checkout stays
// untouched; the kept worktree is reported), a resume continuing in it, a clean run leaving no worktree, the refusal for
// tracked changes, and Agent{input_files}.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { gitIn, workstation } from './isolation-helpers.ts';
import { piHome, pis, real, textOf, toolsOf, type Reply, type Wire } from './real-pi.ts';

/**
 * The scripted model. A parent request (it offers Agent) calls Agent as its prompt says; a child request follows a
 * script keyed by the end of its first prompt (an isolated child's starts with the extension's note).
 */
function answer(state: { agent?: string }, request: Wire, { say, call }: Reply) {
  const messages = request.messages as Wire[];
  const last = messages[messages.length - 1];
  if (!toolsOf(request).includes('Agent')) {
    const first = textOf(messages.find(message => message.role === 'user'));
    const latest = textOf(messages.findLast(message => message.role === 'user'));
    const toolResults = messages.filter(message => message.role === 'tool').length;
    if (first.endsWith('child edit') && latest === first) {
      if (toolResults === 0) return call('bash', { command: 'pwd; git rev-parse --abbrev-ref HEAD' });
      if (toolResults === 1) return call('write', { path: 'child.txt', content: 'from the child\n' });
      return say('edited in the worktree');
    }
    if (latest === 'child second') {
      const since = messages.slice(messages.findLastIndex(message => message.role === 'user'));
      if (!since.some(message => message.role === 'tool')) return call('write', { path: 'second.txt', content: 'second\n' });
      return say('second written');
    }
    if (first.endsWith('child look')) return say('looked, changed nothing');
    if (first.endsWith('child inputs')) return say(first.includes('<document path="a.txt">\na\n') ? 'saw a.txt' : 'no documents');
    return say('child done');
  }
  const prompt = textOf(messages.findLast(message => message.role === 'user'));
  if (last?.role === 'tool') {
    const result = textOf(last);
    return say(`tool said: ${result.slice(0, 300)}`);
  }
  if (prompt === 'sa4 isolate') return call('Agent', { description: 'edit in a worktree', prompt: 'child edit', isolation: 'worktree', run_in_background: false });
  if (prompt === 'sa4 resume') return call('Agent', { description: 'more', prompt: 'child second', resume: state.agent, run_in_background: false });
  if (prompt === 'sa4 clean') return call('Agent', { description: 'look', prompt: 'child look', isolation: 'worktree', subagent_type: 'explore', run_in_background: false });
  if (prompt === 'sa4 typed') return call('Agent', { description: 'typed', prompt: 'child edit', subagent_type: 'iso-writer', run_in_background: false });
  if (prompt === 'sa4 inputs') return call('Agent', { description: 'inputs', prompt: 'child inputs', input_files: ['a.txt'], run_in_background: false });
  return say('hello');
}

for (const { bin, version } of pis) {
  test(`Pi ${version} (${bin}): Agent{isolation: "worktree"} edits only its worktree; resume continues there; input_files`, {
    skip: !real, timeout: 180_000,
  }, async t => {
    const { root, repo, head } = await workstation(t);
    const script: { agent?: string } = {};
    const { agentDir, requests, start } = await piHome(t, (request, reply) => answer(script, request, reply), { root, cwd: join(repo, 'src') });
    // The host's Pi gets the registered workspaces (adapters/pi.ts): worktrees go under the one holding the repository.
    const rpc = start(bin, { env: { PF_STATION_WORKSPACES: JSON.stringify([root]),
      GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' } });
    await rpc.idle();

    // 1. An isolated agent: it runs in the worktree's copy of src/ on its branch, writes there; the parent is untouched.
    let from = await rpc.prompt('sa4 isolate');
    const [isolated] = rpc.toolEnds('Agent', from);
    assert.equal(isolated.isError, false, JSON.stringify(isolated.result));
    const details = isolated.result.details;
    script.agent = details.agentId;
    const worktree = details.worktree;
    assert.equal(worktree.state, 'kept');
    assert.equal(worktree.repo, repo);
    assert.equal(worktree.base, head);
    assert.match(worktree.branch, /^polyforge\/agent-[0-9a-f]{8}$/);
    assert.equal(worktree.path, join(root, '.polyforge-worktrees', `repo-${details.agentId.replace(/-/g, '').slice(0, 8)}`));
    assert.equal(worktree.cwd, join(worktree.path, 'src'));
    assert.equal(readFileSync(join(worktree.path, 'src', 'child.txt'), 'utf8'), 'from the child\n');
    assert.equal(existsSync(join(repo, 'src', 'child.txt')), false);
    assert.equal(gitIn(repo, 'status', '--porcelain'), '');
    assert.equal(gitIn(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
    assert.match(textOf(isolated.result), /^edited in the worktree/);
    assert.match(textOf(isolated.result), new RegExp(`Its git worktree was kept: ${worktree.path} \\(branch ${worktree.branch}`));
    assert.match(textOf(isolated.result), /untracked: src\/child\.txt/);
    // What the child saw: its cwd and branch (bash), and the note in front of its task.
    const childRequests = requests.filter(request => !toolsOf(request).includes('Agent'));
    const bashResult = textOf((childRequests.find(request => (request.messages as Wire[]).some(message => message.role === 'tool'))!.messages as Wire[])
      .find(message => message.role === 'tool'));
    assert.equal(bashResult.trim(), `${worktree.cwd}\n${worktree.branch}`);
    const firstPrompt = textOf((childRequests[0].messages as Wire[]).find(message => message.role === 'user'));
    assert.match(firstPrompt, new RegExp(`^You work in an isolated git worktree of ${repo}: ${worktree.path}, on branch ${worktree.branch}`));

    // 2. Resumed, it continues in the same worktree.
    from = await rpc.prompt('sa4 resume');
    const [resumed] = rpc.toolEnds('Agent', from);
    assert.equal(resumed.isError, false, JSON.stringify(resumed.result));
    assert.equal(resumed.result.details.worktree.path, worktree.path);
    assert.equal(readFileSync(join(worktree.path, 'src', 'second.txt'), 'utf8'), 'second\n');
    assert.equal(existsSync(join(repo, 'src', 'second.txt')), false);
    assert.match(textOf(resumed.result), /Changes: 2 untracked files\./);

    // 3. An isolated agent that changes nothing leaves no worktree and no branch.
    from = await rpc.prompt('sa4 clean');
    const [clean] = rpc.toolEnds('Agent', from);
    assert.equal(clean.isError, false, JSON.stringify(clean.result));
    assert.equal(clean.result.details.worktree.state, 'removed');
    assert.equal(existsSync(clean.result.details.worktree.path), false);
    assert.deepEqual(gitIn(repo, 'branch', '--list', '--format=%(refname:short)', 'polyforge/*').split('\n'), [worktree.branch]);

    // 3b. A custom type whose file says `isolation: worktree` isolates without the argument (parsed by agent-files.ts).
    await mkdir(join(agentDir, 'polyforge', 'agents'), { recursive: true });
    await writeFile(join(agentDir, 'polyforge', 'agents', 'iso-writer.md'),
      '---\nname: iso-writer\ndescription: Writes in its own worktree\npi-tools: read, bash, write\nisolation: worktree\n---\nDo the task.\n');
    from = await rpc.prompt('sa4 typed');
    const [typed] = rpc.toolEnds('Agent', from);
    assert.equal(typed.isError, false, JSON.stringify(typed.result));
    assert.equal(typed.result.details.subagentType, 'iso-writer');
    assert.equal(typed.result.details.worktree.state, 'kept');
    assert.notEqual(typed.result.details.worktree.path, worktree.path);
    assert.equal(readFileSync(join(typed.result.details.worktree.cwd, 'child.txt'), 'utf8'), 'from the child\n');
    assert.equal(gitIn(repo, 'status', '--porcelain'), '');
    const branches = [worktree.branch, typed.result.details.worktree.branch].sort();

    // 4. input_files: a.txt (from the parent's cwd) is in front of the child's prompt.
    from = await rpc.prompt('sa4 inputs');
    const [inputs] = rpc.toolEnds('Agent', from);
    assert.equal(textOf(inputs.result), 'saw a.txt');

    // 5. Tracked changes in the parent checkout refuse isolation, nothing made.
    writeFileSync(join(repo, 'README.md'), 'dirty\n');
    from = await rpc.prompt('sa4 isolate');
    const [dirty] = rpc.toolEnds('Agent', from);
    assert.equal(dirty.isError, true);
    assert.match(textOf(dirty.result), /uncommitted changes to tracked files \(README\.md\)/);
    assert.deepEqual(gitIn(repo, 'branch', '--list', '--format=%(refname:short)', 'polyforge/*').split('\n').sort(), branches);
  });
}
