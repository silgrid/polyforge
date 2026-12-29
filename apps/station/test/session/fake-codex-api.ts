import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { TestContext } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { later } from '../../../../test/fixtures/teardown.ts';

export type Item = { type: string; role?: string; content?: { text?: string }[]; output?: unknown };
export type Request = { model: string; instructions?: string; input: Item[]; reasoning?: { effort?: string }; authorization?: string | undefined };

export const said = (item: Item) => (item.content ?? []).map(part => part.text ?? '').join('');
export const usersOf = ({ input }: Request) => input.filter(item => item.type === 'message' && item.role === 'user').map(said);

/** A model that runs the code after `JS:` and then repeats what came back, over 4 seconds after `JS:// slow`;
 *  after `AGENT` it hands the look to a sub-agent, which takes 2 seconds, and after `AGENT wait` waits as long; it answers anything else with the words it got. */
export async function fakeCodexApi(t: TestContext): Promise<{ config: string[]; requests: Request[] }> {
  const requests: Request[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req.setEncoding('utf8')) raw += chunk;
    if (req.method !== 'POST' || !req.url?.endsWith('/responses')) return void res.writeHead(404).end('{}');
    const body: Request = { ...JSON.parse(raw), authorization: req.headers.authorization };
    const id = String(requests.push(body));
    const last = body.input.findLastIndex(item => item.type === 'message' && item.role === 'user');
    const asked = said(body.input[last]!);
    const output = body.input.slice(last + 1).findLast(item => item.type.endsWith('_output'))?.output;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event('response.created', { response: { id } });
    const child = JSON.stringify(body.input.at(-1)).includes('NEW_TASK');
    if (child || (asked === 'AGENT wait' && output !== undefined)) await pause(2000);
    if (output === undefined && asked.startsWith('AGENT')) {
      event('response.output_item.done', { item: { type: 'function_call', id: `fc_${id}`, call_id: `call_${id}`, namespace: 'collaboration', name: 'spawn_agent',
        arguments: JSON.stringify({ task_name: 'probe', message: '看一下', fork_turns: 'none' }) } });
    } else if (output === undefined && asked.startsWith('JS:')) {
      event('response.output_item.done', { item: { type: 'custom_tool_call', id: `ct_${id}`, call_id: `call_${id}`, name: 'exec', input: asked.slice(3) } });
    } else {
      const text = child ? '子代理的结论' : output === undefined ? `答${asked.slice(0, 40)}` : `结果：${JSON.stringify(output)}`;
      const item = { type: 'message', role: 'assistant', id: `msg_${id}` };
      event('response.output_item.added', { item: { ...item, content: [] } });
      event('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: text });
      if (asked.startsWith('JS:// slow')) await pause(4000);
      event('response.output_item.done', { item: { ...item, content: [{ type: 'output_text', text }] } });
    }
    event('response.completed', { response: { id, usage: { input_tokens: 1200, input_tokens_details: { cached_tokens: 200 }, output_tokens: 34,
      output_tokens_details: { reasoning_tokens: 5 }, total_tokens: 1234 } } });
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  later(t, () => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { requests, config: ['model = "gpt-6.1-sol"', 'model_provider = "fake"', `model_providers.fake = { name = "Fake", base_url = "http://127.0.0.1:${address.port}/v1", `
    + 'wire_api = "responses", requires_openai_auth = false, supports_websockets = false, request_max_retries = 1, stream_max_retries = 1 }'] };
}
