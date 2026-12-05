// The migration e2e's model stand-in (run.sh): one HTTP server that answers both wire formats the real harnesses
// speak — OpenAI chat completions (Pi, provider `fixture`) and Anthropic messages (Claude Code, ANTHROPIC_BASE_URL).
// Every answer is `答<last user text>`; every request's user/assistant turns are appended to --log as one JSON line
// {api, model, turns:["user:…","assistant:…",…]}, so the e2e can show that a continued session sent its old turns.
// No credential is checked or stored. Usage: node models.mjs --port 8080 --log <file> [--host 0.0.0.0]
import { appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const port = Number(arg('--port') ?? 8080);
const host = arg('--host') ?? '0.0.0.0';
const log = arg('--log');

function text(message) {
  const content = message.content;
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
  return blocks.filter(block => block && block.type === 'text' && typeof block.text === 'string' && !block.text.startsWith('<system-reminder>'))
    .map(block => block.text).join('').trim();
}

const turns = messages => (Array.isArray(messages) ? messages : [])
  .filter(m => m && (m.role === 'user' || m.role === 'assistant'))
  .map(m => `${m.role}:${text(m)}`).filter(line => !line.endsWith(':'));

function record(api, model, list) {
  if (log) appendFileSync(log, `${JSON.stringify({ api, model, turns: list, at: new Date().toISOString() })}\n`);
}

function answerFor(list) {
  const last = [...list].reverse().find(line => line.startsWith('user:'));
  return `答${(last ?? 'user:').slice('user:'.length).slice(0, 200)}`;
}

function openai(res, request) {
  const list = turns(request.messages);
  record('openai', request.model, list);
  const content = answerFor(list);
  if (request.stream === false) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'mige', object: 'chat.completion', created: 1, model: request.model,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(`data: ${JSON.stringify({ id: 'mige', object: 'chat.completion.chunk', created: 1, model: request.model,
    choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id: 'mige', object: 'chat.completion.chunk', created: 1, model: request.model,
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}

function anthropic(res, request) {
  const list = turns(request.messages);
  record('anthropic', request.model, list);
  const answer = answerFor(list);
  if (!request.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model: request.model,
      content: [{ type: 'text', text: answer }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  event('message_start', { message: { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model: request.model, content: [],
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } });
  event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
  event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: answer } });
  event('content_block_stop', { index: 0 });
  event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
  event('message_stop', {});
  res.end();
}

const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const path = (req.url ?? '').split('?')[0];
  let body;
  try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch { body = {}; }
  if (req.method === 'POST' && /\/chat\/completions$/.test(path)) return openai(res, body);
  if (req.method === 'POST' && /\/v1\/messages$/.test(path)) return anthropic(res, body);
  if (req.method === 'GET' && /\/models$/.test(path)) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ object: 'list', data: [{ id: 'mige-model', object: 'model' }] }));
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end('{"type":"error","error":{"type":"not_found_error","message":"mige stub"}}');
});
server.listen(port, host, () => process.stdout.write(`models listening on ${host}:${port}\n`));
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close(() => process.exit(0)));
