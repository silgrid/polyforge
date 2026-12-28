#!/usr/bin/env node
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

async function* lines(input) {
  let buffer = '';
  for await (const chunk of input.setEncoding('utf8')) {
    const records = (buffer + chunk).split('\n');
    buffer = records.pop();
    yield* records;
  }
}

const args = process.argv.slice(2);
assert.equal(process.env.PF_STATION_PASSWORD, undefined);
assert.equal(process.env.PI_WEB_PASSWORD, undefined);
if (args.includes('--version')) {
  console.log('1.4.0');
  process.exit(0);
}
if (process.env.PF_STATION_PI_FIXTURE_MARKER) appendFileSync(process.env.PF_STATION_PI_FIXTURE_MARKER, `${process.env.PF_STATION_SESSION ?? '-'}\n`);
if (process.env.PF_STATION_PI_FIXTURE_ARGS) {
  const configDirs = ['PI_CODING_AGENT_DIR', 'CLAUDE_CONFIG_DIR'].filter(name => Object.hasOwn(process.env, name));
  appendFileSync(process.env.PF_STATION_PI_FIXTURE_ARGS, `${JSON.stringify({ args, configDirs })}\n`);
}
const arg = flag => args[args.indexOf(flag) + 1];
assert.equal(arg('--mode'), 'rpc');
assert.ok(args.includes('--no-approve') && args.includes('--no-mcp'));
const isCatalog = args.includes('--no-session');
const stateDir = isCatalog ? process.cwd() : arg('--session-dir');
const sessionId = isCatalog ? undefined : arg('--session-id');
const namedSessionFile = join(stateDir, `${sessionId}.jsonl`);
const sessionFile = existsSync(namedSessionFile) ? namedSessionFile : join(stateDir, 'native.jsonl');
let leaf = null;
if (process.env.PF_STATION_PI_FIXTURE_TRANSCRIPT && existsSync(sessionFile)) {
  const last = readFileSync(sessionFile, 'utf8').trim().split('\n').slice(1).at(-1);
  if (last) leaf = JSON.parse(last).id;
}

function persistMessage(role, content) {
  if (!process.env.PF_STATION_PI_FIXTURE_TRANSCRIPT) return;
  const timestamp = new Date().toISOString();
  const header = { type: 'session', version: 3, id: sessionId, timestamp, cwd: process.cwd() };
  if (!existsSync(sessionFile)) appendFileSync(sessionFile, JSON.stringify(header) + '\n', { mode: 0o600 });
  const id = randomBytes(4).toString('hex');
  const entry = { type: 'message', id, parentId: leaf, timestamp, message: { role, content, timestamp: Date.now() } };
  appendFileSync(sessionFile, JSON.stringify(entry) + '\n');
  leaf = id;
}

const send = event => process.stdout.write(JSON.stringify(event) + '\r\n');
const released = async name => {
  while (!existsSync(join(process.cwd(), name))) {
    // Never released: the workstation closed the session.
    if (process.stdin.readableEnded || process.stdin.destroyed) process.exit(0);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};
const models = [
  { provider: 'fixture', id: 'pi-standard', name: 'Pi Standard', reasoning: true, thinkingLevelMap: { xhigh: 'extra' } },
  { provider: 'fixture', id: 'pi-fast', name: 'Pi Fast', reasoning: false },
  { provider: 'second-fixture', id: 'pi-standard', name: 'Pi Standard on another provider', reasoning: true },
];
let model = models[0];
let thinkingLevel = 'medium';
let holding = false;
let browserQueue;
let steerId;
// Pi omits contextUsage until a model has answered; the fixture reports it after 'report usage'.
let contextUsage;
let sessionTotals;
// A manual compaction held ('hold') until a stop, which cancels it as Pi does, or until the release marker.
let compacting;
// What Pi reports between an abort request and its response, when a turn of 'model error …' is stopped.
let stopModelError;
const compaction = process.env.PF_STATION_PI_FIXTURE_COMPACTION;
for await (const line of lines(process.stdin)) {
  const command = JSON.parse(line);
  const respond = (data, error) => send({
    id: command.id, type: 'response', command: command.type, success: error === undefined, data, error,
  });
  if (isCatalog) assert.ok(['get_state', 'get_available_models'].includes(command.type));
  switch (command.type) {
    case 'get_state':
      respond({ sessionId, sessionFile: basename(process.cwd()) === 'wrong' ? join(process.cwd(), 'native.jsonl') : sessionFile,
        model, thinkingLevel, isStreaming: holding, isCompacting: compacting !== undefined,
        ...(compaction ? { autoCompactionEnabled: compaction === 'on' } : {}) });
      break;
    case 'get_available_models': respond({ models }); break;
    case 'set_model': {
      const next = models.find(candidate => command.provider === candidate.provider && command.modelId === candidate.id);
      if (!next || holding) { respond(undefined, 'Model refused'); break; }
      model = next;
      thinkingLevel = model.reasoning ? 'medium' : 'off';
      respond(model);
      break;
    }
    case 'get_available_thinking_levels':
      respond({ levels: model.reasoning ? ['off', 'minimal', 'low', 'medium', 'high', ...(model.thinkingLevelMap ? ['xhigh'] : [])] : ['off'] });
      break;
    case 'set_thinking_level':
      // Simulate a runtime capability narrower than the offline catalog.
      thinkingLevel = !model.reasoning ? 'off' : command.level === 'xhigh' ? 'high' : command.level;
      respond();
      break;
    case 'prompt': {
      if (command.message === 'handled before native run') {
        // Both in one stdout write.
        process.stdout.write([
          { id: command.id, type: 'response', command: 'prompt', success: true, data: { disposition: 'handled' } },
          { type: 'agent_start' },
          { type: 'agent_end' },
          { type: 'agent_settled', aborted: false },
        ].map(event => JSON.stringify(event) + '\r\n').join(''));
        break;
      }
      if (command.message === 'browser-queue') {
        browserQueue = { steering: [], followUp: [] };
        holding = true;
        send({ type: 'agent_start' });
        persistMessage('user', command.message);
        send({ type: 'message_end', message: { role: 'user', content: command.message } });
        respond({ disposition: 'started' });
        break;
      }
      if (command.message === 'stream held') {
        // As Pi's RPC streams it (updates without the partial message): a thinking block, then text at index 1, held until
        // `.fixture-release`; a read call follows, and the run holds again until `.fixture-release-2`.
        const usage = { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
        const reply = { role: 'assistant', content: [], api: 'openai-completions', provider: model.provider, model: model.id, usage,
          stopReason: 'stop', timestamp: Date.now() };
        const update = assistantMessageEvent => send({ type: 'message_update', usage, assistantMessageEvent });
        const read = { toolCallId: 'pi-held-read', toolName: 'read' };
        holding = true;
        send({ type: 'agent_start' });
        send({ type: 'message_start', message: { role: 'user', content: command.message } });
        send({ type: 'message_end', message: { role: 'user', content: command.message } });
        send({ type: 'message_start', message: reply });
        update({ type: 'start' });
        update({ type: 'thinking_start', contentIndex: 0 });
        update({ type: 'thinking_delta', contentIndex: 0, delta: '想一想' });
        update({ type: 'thinking_end', contentIndex: 0, content: '想一想' });
        update({ type: 'text_start', contentIndex: 1 });
        update({ type: 'text_delta', contentIndex: 1, delta: '前半段，' });
        respond({ disposition: 'started' });
        void (async () => {
          await released('.fixture-release');
          update({ type: 'text_delta', contentIndex: 1, delta: '后半段。' });
          update({ type: 'text_end', contentIndex: 1, content: '前半段，后半段。' });
          send({ type: 'message_end', message: { ...reply, content: [{ type: 'thinking', thinking: '想一想' }, { type: 'text', text: '前半段，后半段。' }] } });
          send({ type: 'tool_execution_start', ...read, args: { path: 'held.txt' } });
          await released('.fixture-release-2');
          send({ type: 'tool_execution_end', ...read, isError: false, result: { content: [{ type: 'text', text: 'held' }] } });
          holding = false;
          send({ type: 'agent_end' });
          send({ type: 'agent_settled', aborted: false });
        })();
        break;
      }
      if (command.message === 'hold before agent_start') {
        holding = true;
        respond({ disposition: 'started' });
        break;
      }
      if (command.message === 'settle normally before abort') {
        send({ type: 'agent_start' });
        send({ type: 'agent_end' });
        send({ type: 'agent_settled', aborted: false });
        respond({ disposition: 'started' });
        break;
      }
      if (command.message === 'exit') {
        process.stderr.write('fixture child failed\n');
        process.exit(11);
      }
      if (command.message === 'malformed') {
        process.stdout.write('not-json\n');
        break;
      }
      if (command.message === 'refuse') {
        respond(undefined, 'fixture prompt refused');
        break;
      }
      if (command.message.startsWith('model error ')) {
        // As Pi 1.11.0's RPC reports failed provider calls: each try an empty reply with its error, and an auto_retry_start
        // before each retry, whose wait a stop can end. `end`: 'recover' answers and the next call fails with `later`,
        // 'wait' waits for one more retry until a stop, 'answering' writes a reply until a stop, else Pi gives up. `text` is
        // what the failing reply had written.
        const { error, retries = 0, end, text, later } = JSON.parse(command.message.slice('model error '.length));
        const reply = { role: 'assistant', provider: model.provider, model: model.id, timestamp: Date.now() };
        const failed = { ...reply, content: text ? [{ type: 'text', text }] : [], stopReason: 'error', errorMessage: error };
        const said = (message, start = message) => { send({ type: 'message_start', message: start }); send({ type: 'message_end', message }); };
        const waitRetry = attempt => {
          send({ type: 'agent_end', willRetry: true });
          send({ type: 'auto_retry_start', attempt, maxAttempts: 3, delayMs: 300, errorMessage: error });
        };
        const settle = aborted => { holding = false; send({ type: 'agent_settled', aborted }); };
        respond({ disposition: 'started' });
        holding = true;
        send({ type: 'agent_start' });
        send({ type: 'message_end', message: { role: 'user', content: command.message } });
        for (let attempt = 1; attempt <= retries; attempt++) { said(failed); waitRetry(attempt); send({ type: 'agent_start' }); }
        if (end === 'recover') {
          said({ ...reply, content: [{ type: 'text', text: '好了' }], stopReason: 'stop' }, { ...reply, content: [] });
          send({ type: 'auto_retry_end', success: true, attempt: retries });
          if (later) said({ ...failed, errorMessage: later });
          send({ type: 'agent_end', willRetry: false });
          settle(false);
        } else if (end === 'wait') {
          said(failed);
          waitRetry(retries + 1);
          stopModelError = () => {
            send({ type: 'auto_retry_end', success: false, attempt: retries + 1, finalError: 'Retry cancelled' });
            settle(true);
          };
        } else if (end === 'answering') {
          send({ type: 'message_start', message: { ...reply, content: [] } });
          send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '半句' } });
          stopModelError = () => {
            send({ type: 'message_end', message: { ...reply, content: [{ type: 'text', text: '半句' }], stopReason: 'aborted', errorMessage: 'Request was aborted' } });
            send({ type: 'agent_end', willRetry: false });
            settle(true);
          };
        } else {
          said(failed);
          send({ type: 'agent_end', willRetry: false });
          if (retries) send({ type: 'auto_retry_end', success: false, attempt: retries, finalError: error });
          settle(false);
        }
        break;
      }
      if (command.message === 'report usage') {
        contextUsage = { tokens: 4321.4, contextWindow: 200000, percent: 2.16 };
        sessionTotals = { tokens: { input: 100, output: 50, cacheRead: 3000, cacheWrite: 2000, total: 5150 }, cost: 0.00945 };
        send({ type: 'agent_start' });
        send({ type: 'message_end', message: { role: 'assistant', content: [], provider: model.provider, model: 'pi-routed' } });
        send({ type: 'agent_end' });
        send({ type: 'agent_settled', aborted: false });
        respond({ disposition: 'started' });
        break;
      }
      if (command.message === 'tool input stream') {
        // As Pi 1.7's RPC writes it: no partial message, toolcall_start with the call's id and name, toolcall_end with the
        // call whole. 10 KB of text in 200 deltas, then 20 KB of arguments in 200 deltas at once.
        const usage = { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
        const reply = { role: 'assistant', content: [], api: 'openai-completions', provider: model.provider, model: model.id, usage,
          stopReason: 'toolUse', timestamp: Date.now() };
        const update = assistantMessageEvent => send({ type: 'message_update', usage, assistantMessageEvent });
        const args = { path: 'big.md', content: 'y'.repeat(20_000) };
        const call = { type: 'toolCall', id: 'pi-stream-write', name: 'write', arguments: args };
        const text = '文'.repeat(50);
        send({ type: 'agent_start' });
        send({ type: 'message_start', message: reply });
        update({ type: 'start' });
        update({ type: 'text_start', contentIndex: 0 });
        for (let n = 0; n < 200; n++) update({ type: 'text_delta', contentIndex: 0, delta: text });
        update({ type: 'text_end', contentIndex: 0, content: text.repeat(200) });
        update({ type: 'toolcall_start', contentIndex: 1, id: call.id, toolName: call.name });
        const json = JSON.stringify(args);
        for (let n = 0; n < 200; n++) update({ type: 'toolcall_delta', contentIndex: 1, delta: json.slice(n * 101, (n + 1) * 101) });
        update({ type: 'toolcall_end', contentIndex: 1, toolCall: call });
        send({ type: 'message_end', message: { ...reply, content: [{ type: 'text', text: text.repeat(200) }, call] } });
        send({ type: 'tool_execution_start', toolCallId: call.id, toolName: call.name, args });
        send({ type: 'tool_execution_end', toolCallId: call.id, toolName: call.name, isError: false, result: { content: [{ type: 'text', text: 'Wrote big.md' }] } });
        send({ type: 'agent_end' });
        send({ type: 'agent_settled', aborted: false });
        respond({ disposition: 'started' });
        break;
      }
      if (command.message === 'edit sequence') {
        const edit = { toolCallId: 'pi-edit-1', toolName: 'edit' };
        const write = { toolCallId: 'pi-write-1', toolName: 'write' };
        const failed = { toolCallId: 'pi-write-2', toolName: 'write' };
        const patch = '--- notes.md\n+++ notes.md\n@@ -1,2 +1,2 @@\n # Notes\n-old line\n+new line\n';
        send({ type: 'agent_start' });
        send({ type: 'tool_execution_start', ...edit, args: { path: 'notes.md', edits: [{ oldText: 'old line', newText: 'new line' }] } });
        send({ type: 'tool_execution_end', ...edit, isError: false, result: {
          content: [{ type: 'text', text: 'Successfully replaced 1 block(s) in notes.md.' }], details: { diff: 'display only', patch },
        } });
        send({ type: 'tool_execution_start', ...write, args: { path: 'new.md', content: 'first\nsecond\n' } });
        send({ type: 'tool_execution_end', ...write, isError: false, result: { content: [{ type: 'text', text: 'Wrote new.md' }] } });
        send({ type: 'tool_execution_start', ...failed, args: { path: 'denied.md', content: 'never' } });
        send({ type: 'tool_execution_end', ...failed, isError: true, result: { content: [{ type: 'text', text: 'EACCES' }] } });
        send({ type: 'agent_end' });
        send({ type: 'agent_settled', aborted: false });
        respond({ disposition: 'started' });
        break;
      }
      if (command.message === 'image sequence') {
        // As Pi reports them: the bytes inline in each block.
        const read = { toolCallId: 'pi-read-image', toolName: 'read' };
        const content = [{ type: 'text', text: command.message }, ...command.images];
        send({ type: 'agent_start' });
        send({ type: 'message_start', message: { role: 'user', content } });
        send({ type: 'message_end', message: { role: 'user', content } });
        send({ type: 'tool_execution_start', ...read, args: { path: 'shot.png' } });
        send({ type: 'tool_execution_end', ...read, isError: false, result: { content: [{ type: 'text', text: 'Read image file [image/png]' },
          command.images[0], { type: 'image', mimeType: 'image/svg+xml', data: 'PHN2Zy8+' }] } });
        send({ type: 'message_end', message: { role: 'toolResult', toolCallId: read.toolCallId, content: command.images } });
        send({ type: 'agent_end' });
        send({ type: 'agent_settled', aborted: false });
        respond({ disposition: 'started' });
        break;
      }
      if (command.message === 'tool sequence') {
        const a = { toolCallId: 'pi-read-1', toolName: 'read' };
        const b = { toolCallId: 'pi-read-2', toolName: 'read' };
        const missing = { toolCallId: 'pi-incomplete', toolName: 'grep' };
        const oversized = { content: [{ type: 'text', text: '🧰\n"'.repeat(5000) }] };
        send({ type: 'agent_start' });
        send({ type: 'tool_execution_start', ...a, args: { path: 'fixture-a.txt' } });
        send({ type: 'tool_execution_start', ...b, args: { path: 'fixture-b.txt' } });
        send({ type: 'tool_execution_update', ...a, partialResult: oversized });
        send({ type: 'tool_execution_end', ...b, result: { content: [{ type: 'text', text: 'not found' }] }, isError: true });
        send({ type: 'tool_execution_end', ...a, result: oversized, isError: false });
        send({ type: 'tool_execution_start', ...missing, args: { pattern: 'fixture' } });
        send({ type: 'agent_end' });
        send({ type: 'agent_settled', aborted: true });
        respond({ disposition: 'started' });
        break;
      }
      // One rapid run completes before the acceptance response. Split stdout in
      // the middle of a UTF-8 character and include a JSON-safe line separator.
      send({ id: 'unmatched', type: 'response', command: 'prompt', success: false });
      send({ type: 'agent_start' });
      persistMessage('user', command.message);
      const bytes = Buffer.from(JSON.stringify({ type: 'message_end', message: { role: 'user', content: command.message } }) + '\n');
      const cut = bytes.indexOf(Buffer.from('你')) + 1;
      process.stdout.write(bytes.subarray(0, cut));
      await new Promise(done => setTimeout(done, 10));
      process.stdout.write(bytes.subarray(cut));
      send({ type: 'agent_end' });
      send({ type: 'agent_settled', aborted: false });
      respond({ disposition: 'started' });
      break;
    }
    case 'steer':
      assert.ok(holding);
      if (browserQueue) {
        browserQueue.steering.push(command.message);
        send({ type: 'queue_update', ...browserQueue });
        respond({ disposition: 'queued' });
        break;
      }
      assert.equal(command.message, 'steering');
      assert.deepEqual(command.images, [{ type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' }]);
      steerId = command.id;
      send({ id: 'unmatched', type: 'response', command: 'steer', success: true, data: { disposition: 'queued' } });
      send({ type: 'queue_update', steering: ['steering'], followUp: [] });
      break;
    case 'follow_up':
      assert.ok(holding);
      if (browserQueue) {
        browserQueue.followUp.push(command.message);
        send({ type: 'queue_update', ...browserQueue });
        respond({ disposition: 'queued' });
        break;
      }
      assert.equal(command.message, 'refused follow-up');
      assert.equal(command.images, undefined);
      assert.ok(steerId && steerId !== command.id);
      respond(undefined, 'fixture follow-up refused');
      send({ id: steerId, type: 'response', command: 'steer', success: true, data: { disposition: 'queued' } });
      break;
    case 'get_session_stats':
      respond({ sessionId, sessionFile, totalMessages: 0, ...(contextUsage ? { contextUsage } : {}), ...sessionTotals });
      break;
    case 'clear_queue':
      send({ type: 'queue_update', steering: [], followUp: [] });
      respond({ steering: [], followUp: [] });
      break;
    case 'abort':
      if (compacting) {
        send({ type: 'compaction_end', reason: 'manual', aborted: true, willRetry: false });
        send({ id: compacting, type: 'response', command: 'compact', success: false, error: 'Compaction cancelled' });
        compacting = undefined;
      }
      stopModelError?.();
      stopModelError = undefined;
      if (holding) {
        holding = false;
        if (!browserQueue) send({ type: 'agent_start' });
        browserQueue = undefined;
        send({ type: 'agent_end' });
        send({ type: 'agent_settled', aborted: true });
      }
      respond();
      break;
    // The prompt template is never offered.
    case 'get_commands':
      respond({ commands: [
        { name: 'review', description: 'Review the working tree', source: 'extension', sourceInfo: { path: '/fixture/review.ts' } },
        { name: 'fix-tests', description: 'A prompt template', source: 'prompt' },
        { name: 'skill:polyforge', description: '把自然语言路由到 pf 动词', source: 'skill' },
      ] });
      break;
    // As Pi reports it. 'refuse' is a session too small, 'hold' runs until a stop or the release marker.
    case 'compact':
      if (process.env.PF_STATION_PI_FIXTURE_ARGS) {
        appendFileSync(process.env.PF_STATION_PI_FIXTURE_ARGS, `${JSON.stringify({ compact: command.customInstructions ?? null })}\n`);
      }
      send({ type: 'compaction_start', reason: 'manual' });
      if (command.customInstructions === 'hold') {
        compacting = command.id;
        void (async () => {
          await released('.fixture-compact-release');
          if (compacting !== command.id) return;
          compacting = undefined;
          send({ type: 'compaction_end', reason: 'manual', aborted: false, willRetry: false, result: { summary: 'fixture summary', tokensBefore: 1000 } });
          respond({ summary: 'fixture summary', tokensBefore: 1000 });
        })();
        break;
      }
      if (command.customInstructions === 'refuse') {
        send({ type: 'compaction_end', reason: 'manual', aborted: false, willRetry: false, errorMessage: 'Nothing to compact (session too small)' });
        respond(undefined, 'Nothing to compact (session too small)');
        break;
      }
      send({ type: 'compaction_end', reason: 'manual', aborted: false, willRetry: false, result: { summary: 'fixture summary', tokensBefore: 1000 } });
      respond({ summary: 'fixture summary', tokensBefore: 1000 });
      break;
    default:
      throw new Error(`Unexpected fixture command ${command.type}`);
  }
}
