// carries: packages/session/src/pi-extensions/subagents/* packages/session/src/pi-extensions/common.ts
// A custom type from <data root>/agents/*.md with a real Pi (real-pi.ts): its prompt, tools and (host default chain) model
// reach the child Pi; the Agent tool lists it; a chain model that is gone falls back to the parent's model and the result says so.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { piHome, pis, real, textOf, toolsOf, type Reply, type Wire } from './real-pi.ts';

/** Parent requests (they offer Agent) follow the prompt; a child answers with what it was given. */
function answer(request: Wire, { say, call }: Reply) {
  const messages = request.messages as Wire[];
  const last = messages[messages.length - 1];
  if (!toolsOf(request).includes('Agent')) return say(`child on ${request.model} with ${toolsOf(request).sort().join(',')}`);
  if (last?.role === 'tool') return say(`tool said: ${textOf(last).slice(0, 600)}`);
  const prompt = textOf(messages.findLast(message => message.role === 'user'));
  if (prompt === 'sa3 type') return call('Agent', { description: 'review', prompt: 'child type', subagent_type: 'reviewer', run_in_background: false });
  if (prompt === 'sa3 unknown') return call('Agent', { description: 'x', prompt: 'child type', subagent_type: 'nobody', run_in_background: false });
  return say('hello');
}

for (const { bin, version } of pis) {
  test(`Pi ${version} (${bin}): a custom type's prompt, tools and default-chain model take effect; a gone chain model falls back to the parent's`, {
    skip: !real, timeout: 180_000,
  }, async t => {
    const { data, requests, provider, setProviders, start } = await piHome(t, answer);
    const providers = { fixture: provider(['station-fixture', 'station-fixture-2'].map(id => ({ id, input: ['text'] }))) };
    await setProviders({ ...providers, tiered: provider([{ id: 'tier-model', input: ['text'] }]) });
    await mkdir(join(data, 'agents'));
    // A custom type (the shared format, PROTOCOL.md §10), and the host's resolution of the default chain it names.
    await writeFile(join(data, 'agents', 'reviewer.md'), [
      '---', 'name: reviewer', 'description: Reviews a change for bugs', 'model: default', 'pi-tools: read, ls',
      'claude-tools: Read, Glob', '---', '', 'CANARY-REVIEWER: you review code.', '',
    ].join('\n'));
    await writeFile(join(data, 'settings.json'), JSON.stringify({ subagents: { default: { model: 'tiered/tier-model' } } }));

    const rpc = start(bin);
    await rpc.idle();

    // 1. The type runs: its tools only, its prompt after Pi's own system prompt, the default chain's model; the parent offered it.
    let before = requests.length;
    let from = await rpc.prompt('sa3 type');
    const parent = requests.slice(before).find(request => toolsOf(request).includes('Agent'))!;
    const agentTool = (parent.tools as Wire[]).find(tool => tool.function.name === 'Agent')!.function;
    assert.match(agentTool.description, /- reviewer: Reviews a change for bugs/);
    assert.equal(agentTool.parameters.properties.subagent_type.enum, undefined);
    const [ran] = rpc.toolEnds('Agent', from);
    assert.equal(ran.isError, false, JSON.stringify(ran.result));
    assert.equal(textOf(ran.result), 'child on tier-model with ls,read');
    assert.equal(ran.result.details.subagentType, 'reviewer');
    const child = requests.slice(before).find(request => !toolsOf(request).includes('Agent'))!;
    assert.equal(child.model, 'tier-model');
    assert.deepEqual(toolsOf(child).sort(), ['ls', 'read']);
    const system = textOf((child.messages as Wire[]).find(message => message.role === 'system' || message.role === 'developer'));
    assert.match(system, /You are a subagent: another agent delegated one task to you[\s\S]*CANARY-REVIEWER: you review code\./);

    // 2. The chain model's provider is removed after this Pi started (its registry may still list it): the agent runs on the
    //    parent's model and the result says so, it does not fail.
    await setProviders(providers);
    before = requests.length;
    from = await rpc.prompt('sa3 type');
    const [fellBack] = rpc.toolEnds('Agent', from);
    assert.equal(fellBack.isError, false, JSON.stringify(fellBack.result));
    // Which check caught it (the registry, or Pi's startup error and a relaunch) depends on whether Pi reloaded models.json.
    t.diagnostic(textOf(fellBack.result));
    assert.match(textOf(fellBack.result), /^child on station-fixture with ls,read\n\n\[The subagent model tiered\/tier-model( \(the host default chain, type reviewer\))? is not available in Pi .*; this agent runs on the parent session's model \(fixture\/station-fixture\) instead\.\]$/);
    assert.deepEqual([...new Set(requests.slice(before).filter(request => !toolsOf(request).includes('Agent')).map(request => request.model))], ['station-fixture']);

    // 2b. A chain model this Pi's registry does not list (a known provider, so Pi itself would only warn and send the
    //     unknown id): caught before the start, on the parent's model.
    await writeFile(join(data, 'settings.json'), JSON.stringify({ subagents: { default: { model: 'fixture/never-there' } } }));
    before = requests.length;
    from = await rpc.prompt('sa3 type');
    const [unlisted] = rpc.toolEnds('Agent', from);
    assert.match(textOf(unlisted.result), /^child on station-fixture with ls,read\n\n\[The subagent model fixture\/never-there \(the host default chain, type reviewer\) is not available in Pi \(it was removed\)/);
    assert.ok(!requests.slice(before).some(request => request.model === 'never-there'));

    // 3. An unknown type fails with the list.
    from = await rpc.prompt('sa3 unknown');
    const [unknown] = rpc.toolEnds('Agent', from);
    assert.equal(unknown.isError, true);
    assert.match(textOf(unknown.result), /unknown subagent_type "nobody"; available: general-purpose, explore, reviewer\./);
  });
}
