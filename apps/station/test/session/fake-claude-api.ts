// The local Anthropic Messages server the tests with a real Claude Code CLI point it at: no account, no real model.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { TestContext } from 'node:test';
import { later } from '../../../../test/fixtures/teardown.ts';

export type Wire = Record<string, unknown>;
/** One block of an answer; a tool call stops the turn for its result. */
export type Block = { text: string } | { tool: string; input: Wire };

export const toolsOf = (body: Wire) => (Array.isArray(body.tools) ? (body.tools as { name: string }[]).map(tool => tool.name) : []);

/** Serves `answer`'s blocks to each Messages request until the test ends; anything else is a 404, told to `other` first. */
export async function fakeClaudeApi(t: TestContext, answer: (body: Wire & { messages: Wire[] }) => Block[] | Promise<Block[]>, other: (url: string) => void = () => {}): Promise<string> {
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req.setEncoding('utf8')) raw += chunk;
    if (req.method !== 'POST' || !req.url?.startsWith('/v1/messages') || req.url.startsWith('/v1/messages/count_tokens')) {
      other(req.url ?? '');
      res.writeHead(404, { 'content-type': 'application/json' }).end('{"type":"error","error":{"type":"not_found_error","message":"fixture"}}');
      return;
    }
    const body = JSON.parse(raw) as Wire & { messages: Wire[] };
    const blocks = await answer(body);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type: string, data: Wire) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event('message_start', { message: { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model: body.model, content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    for (const [index, block] of blocks.entries()) {
      const [start, delta] = 'text' in block ? [{ type: 'text', text: '' }, { type: 'text_delta', text: block.text }]
        : [{ type: 'tool_use', id: `toolu_${randomUUID().replaceAll('-', '')}`, name: block.tool, input: {} }, { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }];
      event('content_block_start', { index, content_block: start });
      event('content_block_delta', { index, delta });
      event('content_block_stop', { index });
    }
    event('message_delta', { delta: { stop_reason: blocks.some(block => 'tool' in block) ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
    event('message_stop', {});
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  later(t, async () => {
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return `http://127.0.0.1:${address.port}`;
}
