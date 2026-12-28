// carries: packages/session/src/pi-extensions/*
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { parseProcStat } from '@polyforge/kernel';
import { piHome, pis, real, textOf, toolsOf, type Reply, type Wire } from './real-pi.ts';

/**
 * The parent session is the request that offers the Agent tool; a child offers only its profile's tools. A notification
 * reaches the model as a user message.
 */
async function answer(hung: { closed: boolean }, request: Wire, { res, say, call }: Reply) {
  const messages = request.messages as Wire[];
  const last = messages[messages.length - 1];
  const parent = toolsOf(request).includes('Agent');
  if (last?.role === 'tool') return say(parent ? 'ack' : 'child done');
  const prompt = textOf(last);
  if (!parent) {
    if (prompt.includes('child hang')) return void res.on('close', () => { hung.closed = true; });
    if (prompt.includes('child slow')) await delay(800);
    if (prompt.includes('child list')) return call('ls', { path: '.' });
    return say('child done');
  }
  if (prompt.startsWith('Background task') || prompt.startsWith('Background agent')) return say('noted');
  const bg = /^run bg: (.*)$/s.exec(prompt);
  if (bg) return call('bg_run', { command: bg[1] });
  if (prompt === 'agent fg') return call('Agent', { description: 'list files', prompt: 'child list', subagent_type: 'explore', run_in_background: false });
  if (prompt === 'agent bg') return call('Agent', { description: 'slow child', prompt: 'child slow', run_in_background: true });
  if (prompt === 'agent hang') return call('Agent', { description: 'hanging child', prompt: 'child hang', run_in_background: false });
  return say('hello');
}

for (const { bin, version } of pis) {
  test(`Pi ${version} (${bin}): -e loads both extensions; foreground Agent; background task wake; host stop; background Agent; Stop during Agent`, {
    skip: !real, timeout: 120_000,
  }, async t => {
    const hung = { closed: false };
    const { agentDir, data, cwd, requests, start } = await piHome(t, (request, reply) => answer(hung, request, reply));
    await writeFile(join(cwd, 'fixture.txt'), 'fixture\n');
    const rpc = start(bin, { background: true });

    const handshakes = await rpc.handshakes();
    assert.deepEqual(handshakes.map(value => value.polyforgeExtension).sort(), ['bg-tasks', 'subagents']);
    for (const value of handshakes) assert.equal(value.protocol, 2);
    const state = await rpc.request({ type: 'get_state' });
    assert.equal(state.success, true, JSON.stringify(state));
    assert.equal(state.data.sessionId, rpc.id);

    let from = await rpc.prompt('agent fg');
    const updates = rpc.events.slice(from).filter(event => event.type === 'tool_execution_update' && event.toolName === 'Agent')
      .map(event => event.partialResult?.details);
    assert.ok(updates.length >= 2, `updates: ${updates.length}`);
    for (const details of updates) {
      assert.equal(details.kind, 'polyforge-subagent');
      assert.equal(details.background, false);
      assert.ok(Buffer.byteLength(JSON.stringify(details)) < 8 * 1024);
    }
    assert.equal(updates.at(-1).status, 'completed');
    assert.equal(updates.at(-1).result, 'child done');
    assert.ok(updates.some(details => details.tools.some((tool: Wire) => tool.name === 'ls' && tool.status === 'success')));
    const end = rpc.events.slice(from).find(event => event.type === 'tool_execution_end' && event.toolName === 'Agent')!;
    assert.equal(end.isError, false, JSON.stringify(end.result));
    assert.match(textOf(end.result), /child done/);
    const fgFile = updates.at(-1).sessionFile as string;
    assert.ok(fgFile.startsWith(join(data, 'subagents', rpc.id) + '/') && existsSync(fgFile), fgFile);
    const childRequest = requests.find(request => textOf((request.messages as Wire[]).find(message => message.role === 'user')) === 'child list');
    assert.ok(childRequest, 'the child asked the model');
    assert.deepEqual((childRequest.tools as Wire[]).map(tool => tool.function.name).sort(), ['bash', 'find', 'grep', 'ls', 'read']);
    assert.match(textOf((childRequest.messages as Wire[])[0]), /exploration subagent/);

    from = await rpc.prompt('run bg: echo from-background');
    const done = await rpc.until(() => rpc.entries('polyforge.bg-task', from).find(entry => entry.status !== 'running'), 'task end');
    assert.equal(done.status, 'succeeded');
    assert.equal(readFileSync(done.logPath, 'utf8'), 'from-background\n');
    assert.ok(done.logPath.startsWith(join(data, 'bg-tasks', rpc.id) + '/'));
    const running = rpc.entries('polyforge.bg-task', from).find(entry => entry.status === 'running')!;
    assert.equal(running.id, done.id);
    assert.ok(running.wrapperPid > 0 && typeof running.wrapperStart === 'number');
    // The wake is a run of its own, with no prompt command in between.
    const promptEnd = from + rpc.events.slice(from).findIndex(event => event.type === 'agent_settled');
    const wake = await rpc.until(events => {
      const index = events.slice(promptEnd).findIndex(event => event.type === 'message_end' &&
        event.message?.role === 'custom' && event.message.customType === 'polyforge.bg-task-notification');
      return index < 0 ? undefined : promptEnd + index;
    }, 'task notification');
    assert.ok(rpc.events.slice(promptEnd, wake).some(event => event.type === 'agent_start'));
    assert.ok(textOf(rpc.events[wake].message).startsWith(`Background task \`${done.id}\` succeeded`));
    await rpc.until(events => events.slice(wake).find(event => event.type === 'agent_settled'), 'wake run');
    assert.ok(rpc.events.slice(wake).some(event => event.type === 'message_end' && textOf(event.message) === 'noted'));

    // The host's stop checks the wrapper's start time before SIGTERM.
    from = await rpc.prompt('run bg: sleep 30');
    const sleeping = await rpc.until(() => rpc.entries('polyforge.bg-task', from).find(entry => entry.status === 'running'), 'sleep task');
    assert.equal(Number(parseProcStat(readFileSync(`/proc/${sleeping.wrapperPid}/stat`, 'utf8'))?.start), sleeping.wrapperStart);
    process.kill(sleeping.wrapperPid, 'SIGTERM');
    const stopped = await rpc.until(() => rpc.entries('polyforge.bg-task', from).find(entry => entry.status !== 'running'), 'stopped task');
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.reason, 'stopped');
    await rpc.until(events => events.slice(from).find(event => event.type === 'message_end' &&
      event.message?.customType === 'polyforge.bg-task-notification' && /was stopped/.test(textOf(event.message))), 'stop notification');
    await rpc.idle();
    assert.throws(() => process.kill(-sleeping.wrapperPid, 0), /ESRCH/);

    from = await rpc.prompt('agent bg');
    const started = rpc.events.slice(from).find(event => event.type === 'tool_execution_end' && event.toolName === 'Agent')!;
    assert.equal(started.isError, false, JSON.stringify(started.result));
    assert.match(textOf(started.result), /Started background agent/);
    const agentDone = await rpc.until(() => rpc.entries('polyforge.subagent', from).find(entry => entry.status !== 'running'), 'agent end');
    assert.equal(agentDone.status, 'completed');
    const agentRunning = rpc.entries('polyforge.subagent', from).find(entry => entry.status === 'running')!;
    assert.equal(agentRunning.agentId, agentDone.agentId);
    assert.ok(agentRunning.childPid > 0 && typeof agentRunning.childStart === 'number');
    assert.ok(agentRunning.sessionFile.startsWith(join(data, 'subagents', rpc.id, agentRunning.agentId) + '/'));
    assert.ok(existsSync(agentDone.sessionFile));
    const agentNotice = await rpc.until(events => events.slice(from).find(event => event.type === 'message_end' &&
      event.message?.customType === 'polyforge.subagent-notification'), 'agent notification');
    assert.match(textOf(agentNotice.message), /completed: slow child[\s\S]*child done/);
    await rpc.until(events => events.slice(from).filter(event => event.type === 'message_end' && textOf(event.message) === 'noted').length ? true : undefined, 'agent wake answer');
    await rpc.idle();

    await rpc.idle();
    from = rpc.events.length;
    const hangPrompt = rpc.request({ type: 'prompt', message: 'agent hang' });
    await rpc.until(events => events.slice(from).find(event => event.type === 'tool_execution_update' && event.toolName === 'Agent'), 'hanging agent');
    assert.equal((await hangPrompt).success, true);
    await delay(300);
    // The abort's response comes once the aborted run settled; idle() then confirms nothing else runs.
    assert.equal((await rpc.request({ type: 'abort' })).success, true);
    await rpc.idle();
    const hangEvents = rpc.events.slice(from);
    const hangEnd = hangEvents.findIndex(event => event.type === 'tool_execution_end' && event.toolName === 'Agent');
    assert.ok(hangEnd > 0, hangEvents.map(event => event.type).join(','));
    assert.equal(hangEvents[hangEnd].isError, true);
    const hangUpdates = hangEvents.slice(0, hangEnd).filter(event => event.type === 'tool_execution_update' && event.toolName === 'Agent');
    assert.equal(hangUpdates.at(-1)!.partialResult.details.status, 'stopped');
    await rpc.until(() => hung.closed || undefined, 'the child connection to close');

    assert.equal(existsSync(join(agentDir, 'extensions')), false);
  });
}
