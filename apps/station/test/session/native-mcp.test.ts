// carries: packages/session/src/adapters/pi.ts packages/session/src/adapters/pi-options.ts packages/session/src/pi-extensions/policy/* apps/station/src/production.ts
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { allowAll, presets } from '@polyforge/session/host';
import type { Access } from '@polyforge/session/host';
import { readConfig } from '@polyforge/settings/host';
import { later } from '../../../../test/fixtures/teardown.ts';
import { production } from '../../src/production.ts';
import { owner } from '../../src/services.ts';
import { piHome, processEnv, real, textOf, toolsOf, until, type Wire } from './real-pi.ts';

const T = { skip: !real, timeout: 60_000 };

const mcpServer = `import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const result = method === 'initialize' ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
    : method === 'tools/list' ? { tools: [{ name: 'lookup', description: 'look up', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }] }
    : method === 'tools/call' ? { content: [{ type: 'text', text: 'FOUND ' + params.arguments.q }] } : {};
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
});`;
const script = 'const found = await tools.mcp__good__lookup({ q: "x" }); return found.content[0].text';

async function session(t: TestContext, start: { access?: Access; step?: boolean }) {
  const h = await piHome(t, (_request, { n, say, call }) => {
    if (!n && !start.step) call('codemode', { code: script, input: script, script });
    else say('done');
  });
  const server = join(h.root, 'mcp.mjs');
  await writeFile(server, mcpServer);
  await writeFile(join(h.agentDir, 'mcp.json'), JSON.stringify({ mcpServers: { good: { command: process.execPath, args: [server] } } }));
  processEnv(t, { ...h.env, PF_STATION_PI: 'pi' });
  const station = production(readConfig({ PF_STATION_PASSWORD: 'fixture', PF_STATION_ORIGIN: 'http://127.0.0.1', PF_STATION_STATE: h.stateDir,
    PF_STATION_WORKSPACE: h.cwd }), undefined, { home: h.home, cwd: h.cwd, env: h.env, log() {} });
  later(t, () => station.close());
  const { sessions } = station.services;
  const { id } = await sessions.start(owner, { harness: 'pi', cwd: h.cwd, requested: { model: { provider: 'fixture', id: 'station-fixture' } },
    ...(start.access && { access: start.access }),
    ...(start.step && { profile: { kind: 'step', env: { PF_STEP: 'build' }, capsuleDir: h.cwd, stepAgent: { harnessRoot: h.stateDir, operatorAgentDir: h.agentDir } } }) });
  later(t, () => sessions.close(id));
  const events: Wire[] = [];
  sessions.subscribe(owner, { id }, event => { events.push(event); });
  await sessions.deliver(owner, { id, text: 'look x up' });
  const settled = () => until(() => events.some(event => event.type === 'prompt_done') || undefined, 'the end of the run', 40_000);
  return { ...h, events, settled, answer: (dialog: string) => sessions.hosts.get(id)!.answer(dialog, { confirmed: true }) };
}

const result = (requests: Wire[]) => textOf((requests[1]!.messages as Wire[]).at(-1));

test('Pi: a session under 全部放行 calls an MCP tool of ~/.pi/agent/mcp.json without asking', T, async t => {
  const { requests, events, settled } = await session(t, { access: allowAll });
  await settled();
  assert.match(result(requests), /FOUND x/);
  assert.ok(!events.some(event => event.type === 'extension_ui_request'));
});

test('Pi: under 按需确认 the MCP call asks, and goes through once allowed', T, async t => {
  const { requests, events, settled, answer } = await session(t, { access: presets.ask });
  const dialog = await until(() => events.find(event => event.type === 'extension_ui_request'), 'the confirmation');
  assert.equal(dialog.title, 'pi 请求使用 mcp__good__lookup');
  assert.equal(requests.length, 1);
  await answer(dialog.id);
  await settled();
  assert.match(result(requests), /FOUND x/);
});

test('Pi: a step gets no MCP tool', T, async t => {
  const { requests, settled } = await session(t, { step: true });
  await settled();
  const tools = toolsOf(requests[0]!);
  assert.ok(tools.includes('bash'));
  assert.deepEqual(tools.filter(name => /mcp|codemode/.test(name)), []);
});
