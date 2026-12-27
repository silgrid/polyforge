// carries: packages/session/src/pi-extensions/subagents/* packages/session/src/pi-extensions/common.ts
// With a real Pi (real-pi.ts): get_subagent_result while running and after the end (and no second announcement), the
// subagent limit from <data root>/settings.json (enforced, and a change applies to the next spawn), and Agent{resume}
// continuing the child's history with the parent's current model.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { piHome, pis, real, textOf, toolsOf, type Reply, type Wire } from './real-pi.ts';

/**
 * The scripted model. A parent request offers the Agent tool and follows a script keyed by its prompt and its last
 * tool result; a child request offers only its profile's tools. `state.agent` is the id of the first background agent.
 */
async function answer(state: { agent?: string; second?: string }, request: Wire, { say, call }: Reply) {
  const messages = request.messages as Wire[];
  const last = messages[messages.length - 1];
  if (!toolsOf(request).includes('Agent')) {
    const prompt = textOf(messages.findLast(message => message.role === 'user'));
    if (prompt === 'child slow ALPHA') {
      await delay(2_500);
      return say('ALPHA noted');
    }
    if (prompt === 'child recall') {
      const seen = messages.some(message => textOf(message).includes('ALPHA'));
      return say(seen ? 'recalled ALPHA' : 'nothing to recall');
    }
    if (prompt === 'child pause') {
      await delay(1_500);
      return say('paused');
    }
    return say('child done');
  }
  const prompt = textOf(messages.findLast(message => message.role === 'user'));
  if (prompt.startsWith('Background agent')) return say('noted');
  if (last?.role === 'tool') {
    const result = textOf(last);
    // The `sa2 start` script: start, hit the limit, read it running, stay busy until it ended, read it again.
    const started = /Started background agent ([0-9a-f-]{36})/.exec(result);
    if (prompt === 'sa2 start' && started) {
      state.agent = started[1];
      return call('Agent', { description: 'over the limit', prompt: 'child done' });
    }
    if (prompt === 'sa2 start' && /already runs 1 subagents \(limit 1/.test(result)) return call('get_subagent_result', { agent_id: state.agent });
    if (prompt === 'sa2 start' && / running: remember/.test(result)) return call('bash', { command: 'sleep 5; echo rested' });
    if (prompt === 'sa2 start' && /rested/.test(result)) return call('get_subagent_result', { agent_id: state.agent });
    if (prompt === 'sa2 pair' && started && !state.second) {
      state.second = started[1];
      return call('Agent', { description: 'pair two', prompt: 'child pause' });
    }
    return say(`tool said: ${result.slice(0, 200)}`);
  }
  if (prompt === 'sa2 start') return call('Agent', { description: 'remember', prompt: 'child slow ALPHA' });
  if (prompt === 'sa2 pair') return call('Agent', { description: 'pair one', prompt: 'child pause' });
  if (prompt === 'sa2 resume') return call('Agent', { description: 'recall', prompt: 'child recall', resume: state.agent, run_in_background: false });
  if (prompt === 'sa2 resume unknown') return call('Agent', { description: 'recall', prompt: 'child recall', resume: randomUUID() });
  return say('hello');
}

for (const { bin, version } of pis) {
  test(`Pi ${version} (${bin}): get_subagent_result running and after the end; the subagent limit and its change; Agent{resume} continues the history`, {
    skip: !real, timeout: 180_000,
  }, async t => {
    const script: { agent?: string; second?: string } = {};
    const { data, requests, start } = await piHome(t, (request, reply) => answer(script, request, reply),
      { models: ['station-fixture', 'station-fixture-2'].map(id => ({ id, input: ['text'] })) });
    // What the host publishes from the Harness setting (session-defaults.ts): one subagent at a time.
    await writeFile(join(data, 'settings.json'), JSON.stringify({ subagents: { limit: 1 } }));

    const rpc = start(bin);
    await rpc.idle();

    // 1. Start a background agent; a second spawn is over the limit (1); get_subagent_result reads it running, then
    //    ended, within the same turn. Its result came through the tool: no notification follows.
    let from = await rpc.prompt('sa2 start');
    const agentId = script.agent!;
    assert.ok(agentId, 'the first agent started');
    const agentEnds = rpc.toolEnds('Agent', from);
    assert.equal(agentEnds.length, 2);
    assert.equal(agentEnds[1].isError, true);
    assert.match(textOf(agentEnds[1].result), /This session already runs 1 subagents \(limit 1, set in Polyforge's Harness settings\)/);
    const results = rpc.toolEnds('get_subagent_result', from);
    assert.equal(results.length, 2);
    assert.equal(results[0].isError, false, JSON.stringify(results[0].result));
    assert.equal(results[0].result.details.status, 'running');
    assert.match(textOf(results[0].result), new RegExp(`^Agent ${agentId} \\(general-purpose, background\\) running: remember`));
    assert.equal(results[1].result.details.status, 'completed');
    assert.match(textOf(results[1].result), /completed: remember[\s\S]*transcript: .*\.jsonl — 1 user \/ 1 assistant messages[\s\S]*Result:\nALPHA noted/);
    await rpc.idle();
    await delay(1_000);
    assert.deepEqual(rpc.notifications(from).map(event => textOf(event.message)), []);

    // 2. A raised limit applies to the next spawn of this running session: two background agents at once.
    await writeFile(join(data, 'settings.json'), JSON.stringify({ subagents: { limit: 2 } }));
    from = await rpc.prompt('sa2 pair');
    const pair = rpc.toolEnds('Agent', from);
    assert.deepEqual(pair.map(event => [event.isError, /Started background agent/.test(textOf(event.result))]), [[false, true], [false, true]]);
    await rpc.until(() => rpc.notifications(from).length === 2 || undefined, 'both pair notifications');
    await rpc.idle();

    // 3. Resume the first agent with the parent's current model, switched since: the child continues its own history.
    assert.equal((await rpc.request({ type: 'set_model', provider: 'fixture', modelId: 'station-fixture-2' })).success, true);
    const firstFile = readdirSync(join(data, 'subagents', rpc.id, agentId)).filter(name => name.endsWith(`_${agentId}.jsonl`));
    assert.equal(firstFile.length, 1);
    from = await rpc.prompt('sa2 resume');
    const [resumed] = rpc.toolEnds('Agent', from);
    assert.equal(resumed.isError, false, JSON.stringify(resumed.result));
    assert.equal(textOf(resumed.result), 'recalled ALPHA');
    assert.equal(resumed.result.details.agentId, agentId);
    assert.equal(resumed.result.details.sessionFile, join(data, 'subagents', rpc.id, agentId, firstFile[0]));
    assert.deepEqual(readdirSync(join(data, 'subagents', rpc.id, agentId)).filter(name => name.endsWith('.jsonl')), firstFile);
    const childRequest = requests.findLast(request => !toolsOf(request).includes('Agent') &&
      textOf((request.messages as Wire[]).findLast(message => message.role === 'user')) === 'child recall')!;
    assert.equal(childRequest.model, 'station-fixture-2');
    const childTexts = (childRequest.messages as Wire[]).map(message => [message.role, textOf(message)]);
    assert.deepEqual(childTexts.filter(([role]) => role !== 'system'),
      [['user', 'child slow ALPHA'], ['assistant', 'ALPHA noted'], ['user', 'child recall']]);
    // The child still has its profile's tools only.
    assert.deepEqual((childRequest.tools as Wire[]).map(tool => tool.function.name).sort(), ['bash', 'edit', 'find', 'grep', 'ls', 'read', 'write']);

    // 4. A subagent model on the host default chain (resolved and published by the host) replaces the parent's: the parent is back
    //    on station-fixture, the resumed child runs on station-fixture-2.
    assert.equal((await rpc.request({ type: 'set_model', provider: 'fixture', modelId: 'station-fixture' })).success, true);
    await writeFile(join(data, 'settings.json'), JSON.stringify({ subagents: { limit: 2, model: { model: 'fixture/station-fixture-2' } } }));
    const before = requests.length;
    from = await rpc.prompt('sa2 resume');
    assert.equal(rpc.toolEnds('Agent', from)[0].isError, false);
    const tiered = requests.slice(before).filter(request => !toolsOf(request).includes('Agent'));
    assert.deepEqual([...new Set(tiered.map(request => request.model))], ['station-fixture-2']);
    assert.ok(requests.slice(before).some(request => request.model === 'station-fixture' && toolsOf(request).includes('Agent')));

    // 5. Turned off (a session that loaded the extension before): Agent calls are refused.
    await writeFile(join(data, 'settings.json'), JSON.stringify({ subagents: { enabled: false } }));
    from = await rpc.prompt('sa2 resume');
    const [off] = rpc.toolEnds('Agent', from);
    assert.equal(off.isError, true);
    assert.match(textOf(off.result), /Subagents are turned off in Polyforge's Harness settings/);

    // 6. An id this session never started is refused.
    await writeFile(join(data, 'settings.json'), JSON.stringify({ subagents: {} }));
    from = await rpc.prompt('sa2 resume unknown');
    const [refused] = rpc.toolEnds('Agent', from);
    assert.equal(refused.isError, true);
    assert.match(textOf(refused.result), /no agent [0-9a-f-]+ was started in this session/);
  });
}
