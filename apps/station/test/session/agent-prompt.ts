import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { TestContext } from 'node:test';
import { SESSION_RULES, sessions } from '@polyforge/session/host';
import { saveAgent } from '../../../../test/fixtures/agents.ts';
import { later } from '../../../../test/fixtures/teardown.ts';
import { claude, pi } from './adapters.ts';

export type Sent = { system: string; tools: string[]; text: string };

const user = { kind: 'user' } as const;
const mark = '标记：苹果-7';
const prompt = `你负责审查代码，只看不改。\n\n${mark}`;

/** One session of an agent on 只看, through every way its Harness starts again; `sent` holds what the model received. */
export async function agentPromptEverywhere(t: TestContext, harness: 'claude' | 'pi', { state, cwd, sent, writers }: {
  state: string; cwd: string; sent: Sent[]; writers: string[];
}) {
  const open = () => sessions({ state, workspace: cwd, adapters: { pi, claude },
    ...(harness === 'claude' && { initialOptions: () => ({ requested: { model: { id: 'claude-sonnet-4-5' } } }) }) });
  let service = open();
  const stop = () => Promise.all([...service.hosts.keys()].map(id => service.close(id)));
  later(t, stop);
  const session = (id: string) => service.store.sessions.get(id)!;
  const command = (id: string, input: Record<string, unknown> & { type: string }) =>
    service.command(user, { session: session(id), input, images: [], verify() {}, admitWrite() {} });
  const say = async (id: string, message: string) => {
    await command(id, { type: 'prompt', message });
    for (const deadline = Date.now() + 60_000; service.hosts.get(id)!.status().running; await delay(20)) {
      assert.ok(Date.now() < deadline, `${message} did not end`);
    }
  };
  const told = async (id: string, message: string) => {
    await say(id, message);
    const request = sent.find(({ tools, text }) => tools.length > 3 && text.includes(message));
    assert.ok(request, `${message} did not reach the model`);
    return request;
  };
  // Claude names the tools it loads on demand in a message, one a line.
  const editing = ({ tools, text }: Sent) => writers.filter(tool => tools.includes(tool) || text.includes(`\\n${tool}\\n`));
  const carries = async (id: string, message: string) => {
    const request = await told(id, message), { system } = request;
    assert.equal(system.split(prompt).length - 1, 1, message);
    assert.ok(system.indexOf(SESSION_RULES) >= 0 && system.indexOf(SESSION_RULES) < system.indexOf(prompt), message);
    assert.equal(request.text.includes(mark), false, message);
    assert.deepEqual(editing(request), [], message);
  };

  const agent = await saveAgent(input => service.agents.change(user, input), { name: '代码审查（我的）', prompt, models: [{ harness }], access: 'look' });
  const { sessionId: id } = await service.ensure(user, { agent, cwd });
  await service.agents.change(user, { action: 'delete', id: agent });
  await carries(id, '第一问');
  await carries(id, '第二问');

  await stop();
  service = open();
  await carries(id, '重启以后');
  await command(id, { type: 'reload' });
  await carries(id, '重新加载以后');
  await say(id, '/compact');
  assert.ok(service.store.history(id, 100).messages.some(row => 'source' in row && row.source === 'compaction'), 'nothing was compacted');
  await carries(id, '压缩以后');

  const { messages, entryIds } = service.store.history(id, 100);
  const last = messages.findLastIndex(row => 'role' in row && row.role === 'user');
  const { sessionId: child } = await command(id, { type: 'fork', entryId: entryIds[last] }) as { sessionId: string };
  await carries(child, '分叉以后');

  const { sessionId: plain } = await service.ensure(user, { harness, cwd });
  const request = await told(plain, '普通会话');
  assert.equal(request.system.includes(mark), false);
  assert.deepEqual(editing(request), writers);
}
