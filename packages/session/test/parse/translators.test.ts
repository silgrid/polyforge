// translators.test.ts — Go: internal/polyforge/supervise/{supervise,claude,subagent}_test.go, the translator half
// (polyforge#286 dev.29 HX1). Each case names the Go Test it reproduces; the ones D3c split carry only their parse
// half here (the signals the translator emits), the Tracker half is D3c's.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { claudeCanonicalError, ClaudeTranslator, decodeClaude, decodePi, PiTranslator } from '../../src/parse/index.ts';
import { CauseToolHung, judge, Tracker } from '../../src/supervise/index.ts';
import { RecSink, readFixtureLines, superviseTestdata } from './helpers.ts';

const opts = { timeout: 10_000 };

// --- fixtures: the pinned pi record shapes (Go supervise_test.go:13-28) ---
const fxResponse = '{"id":"pf-1","type":"response","command":"prompt","success":true}';
const fxSettled = '{"type":"agent_settled"}';
const fxAgentStart = '{"type":"agent_start"}';
const fxTurnStart = '{"type":"turn_start"}';
const fxUIRequest = '{"type":"extension_ui_request","request":{"method":"setStatus"}}';
const fxThinking = '{"type":"message_update","assistantMessageEvent":{"type":"thinking_delta","delta":"hm"}}';
const fxText = '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"ok"}}';
const fxToolStart = '{"type":"tool_execution_start","toolCallId":"c1","toolName":"bash","args":{"command":"go test ./..."}}';
const fxToolEnd = '{"type":"tool_execution_end","toolCallId":"c1","toolName":"bash","result":{}}';
const fxAgentEndOK = '{"type":"agent_end","messages":[{"role":"assistant","stopReason":"stop"}],"willRetry":false}';
const fxAgentEndErr = (msg: string) =>
  `{"type":"agent_end","messages":[{"role":"user"},{"role":"assistant","stopReason":"error","errorMessage":${JSON.stringify(msg)}}],"willRetry":false}`;

test('TestPiTranslatorMapsRecordsToStandardSignals', opts, () => {
  const cases: [string, string, string[]][] = [
    ['ui chatter is noise (F15)', fxUIRequest, ['noise']],
    ['command echo is not work', fxResponse, ['noise']],
    ['boot settle is not work', fxSettled, ['noise']],
    ['unparseable line', 'not json', ['noise']],
    ['agent_start is work', fxAgentStart, ['alive']],
    ['turn_start: waiting for the model', fxTurnStart, ['alive', 'waiting']],
    ['thinking_delta', fxThinking, ['output:thinking']],
    ['text_delta', fxText, ['output:text']],
    ['tool start carries name and args', fxToolStart, ['tool_start:bash:{"command":"go test ./..."}']],
    ['tool end', fxToolEnd, ['tool_end:bash']],
    ['agent_end ok', fxAgentEndOK, ['turn_end:true:']],
    ['agent_end with stopReason=error', fxAgentEndErr('429 quota'), ['turn_end:false:429 quota']],
    ['retrying agent_end is not a final error',
      '{"type":"agent_end","messages":[{"role":"assistant","stopReason":"error","errorMessage":"x"}],"willRetry":true}',
      ['turn_end:true:']],
    ['assistant message_end error is only noted',
      '{"type":"message_end","message":{"role":"assistant","stopReason":"error","errorMessage":"boom"}}',
      ['alive', 'error:boom']],
  ];
  for (const [name, line, want] of cases) {
    const rs = new RecSink();
    new PiTranslator(rs).feed(line);
    assert.deepEqual(rs.log, want, name);
  }
  const rs = new RecSink();
  const tr = new PiTranslator(rs);
  tr.exit({ code: 3 });
  assert.deepEqual(rs.log, ['exit:3']);
  assert.equal(tr.granularity(), 'token');
  assert.equal(tr.name(), 'pi');
});

test('TestTranslatorsRouteInnerRecordsToTheirCall', opts, () => {
  const rs = new RecSink();
  new ClaudeTranslator(rs).feed('{"type":"assistant","message":{"content":[{"type":"text","text":"x"}]},"parent_tool_use_id":"toolu_9"}');
  new PiTranslator(rs).feed('{"type":"tool_execution_update","toolCallId":"call_9","toolName":"subagent","partialResult":{}}');
  new PiTranslator(rs).feed('{"type":"tool_execution_update","toolCallId":"call_8","toolName":"bash","partialResult":{}}');
  assert.equal(rs.log.join(','), 'tool_active:toolu_9,tool_active:call_9,alive');
});

test('TestClaudeHeartbeatNeverExtendsATool (parse half: a heartbeat is life, never inner activity)', opts, () => {
  for (const tool of ['Bash', 'Agent']) {
    const rs = new RecSink();
    const tl = new ClaudeTranslator(rs);
    const id = 'toolu_01XvWXEyemL3Lgb5QXAEM1Qk';
    tl.feed(`{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"${id}","name":"${tool}","input":{"command":"sleep 3600"}}]},"parent_tool_use_id":null}`);
    for (let i = 0; i < 62; i++) {
      tl.feed(`{"type":"tool_progress","tool_use_id":"${id}-heartbeat-${i}","tool_name":"${tool}","parent_tool_use_id":"${id}","elapsed_time_seconds":${30 * (i + 1)},"heartbeat":true,"session_id":"2398d2de-4464-4e31-a4fa-1d29c29403b1","uuid":"838a71e6-2bce-4a69-9a9d-81b9a62b3f9e"}`);
    }
    assert.deepEqual(rs.log, ['alive', `tool_start:${tool}:{"command":"sleep 3600"}`, ...Array(62).fill('alive')], tool);
  }
});

test('Claude heartbeats do not extend a tool: 31 minutes of heartbeats are tool_hung', opts, () => {
  const Y = 30 * 60_000;
  for (const tool of ['Bash', 'Agent']) {
    let now = new Date(1_000_000);
    const tr = new Tracker(1, () => now);
    tr.begin({ kind: 'step_started', step: 's', spawnN: 1, harness: '', startedAt: now,
      thresholds: { silenceMs: 10 * 60_000, toolMs: Y, stepTimeoutMs: 24 * 3600_000 } });
    const tl = new ClaudeTranslator(tr);
    const id = 'toolu_01XvWXEyemL3Lgb5QXAEM1Qk';
    tl.feed(`{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"${id}","name":"${tool}","input":{"command":"sleep 3600"}}]},"parent_tool_use_id":null}`);
    for (let i = 0; i < 62; i++) {
      now = new Date(now.getTime() + 30_000);
      tl.feed(`{"type":"tool_progress","tool_use_id":"${id}-heartbeat-${i}","tool_name":"${tool}","parent_tool_use_id":"${id}","elapsed_time_seconds":${30 * (i + 1)},"heartbeat":true}`);
    }
    assert.equal(judge(tr.snapshot(now), now, 60_000)?.cause, CauseToolHung, tool);
  }
});

test('TestClaudeTranslatorReplay', opts, () => {
  const sink = new RecSink();
  const tl = new ClaudeTranslator(sink);
  // Go reads it with bufio.Scanner: every line, blank ones included (a blank line is no record).
  for (const line of readFileSync(`${superviseTestdata}claude-stream-replay.jsonl`, 'utf8').replace(/\n$/, '').split('\n')) {
    tl.feed(line.replace(/\r$/, ''));
  }
  tl.exit({ code: 0 });
  const want = [
    'alive', 'waiting', // init
    'alive', 'alive', // message_start, content_block_start
    'output:thinking',
    'alive', // ping: life, never output
    'output:text',
    'output:toolcall',
    'alive', // message_stop
    'alive', 'tool_start:Bash:{"command":"go test ./..."}', // assistant tool_use
    'tool_end:', 'waiting', // tool_result → next request
    'alive', 'tool_start:Bash:{"command":"sleep 120 && gh pr checks 7","description":"wait for CI"}',
    'tool_end:', 'waiting',
    'alive', 'tool_start:Bash:{"command":"for i in 1 2 3 4 5; do gh pr checks 7 && break; sleep 30; done"}',
    'tool_end:', 'waiting',
    'alive', 'tool_start:Bash:{"command":"sleep 2 && git fetch origin"}',
    'tool_end:', 'waiting',
    'alive', 'tool_start:Bash:{"command":"sleep 1m"}',
    'tool_end:', 'waiting',
    'alive', 'tool_start:Agent:{"description":"review","prompt":"review the diff"}',
    'tool_active:toolu_2', 'tool_active:toolu_2', 'tool_active:toolu_2',
    'tool_end:', 'waiting',
    'alive', 'waiting', 'error:claude-code rate limit (429) (HTTP 429)', // api_retry
    'noise', 'noise', 'noise', // rate_limit_event, task_started, garbage
    'turn_end:true:',
    'exit:0',
  ];
  assert.equal(sink.log.join('\n'), want.join('\n'));
  assert.equal(tl.name(), 'claude');
  assert.equal(tl.granularity(), 'token');
});

test('TestClaudeErrorResult', opts, () => {
  const sink = new RecSink();
  const tl = new ClaudeTranslator(sink);
  tl.feed('{"type":"assistant","error":"rate_limit","message":{"content":[{"type":"text","text":"API Error: 429"}]}}');
  tl.feed('{"type":"result","subtype":"error_during_execution","is_error":true,"result":"","api_error_status":429,"terminal_reason":"api_error"}');
  assert.equal(sink.log.at(-1), 'turn_end:false:claude-code rate limit (429) (HTTP 429, terminal_reason=api_error): API Error: 429');
});

test('TestClaudeCanonicalError', opts, () => {
  assert.equal(claudeCanonicalError('overloaded', 0, '', ''), 'claude-code overloaded (529)');
  assert.equal(claudeCanonicalError('', 503, '', 'x'), 'claude-code upstream connection dropped (HTTP 5xx) (HTTP 503): x');
  assert.equal(claudeCanonicalError('', 0, 'malformed_tool_use_exhausted', ''),
    'claude-code malformed tool call arguments (terminal_reason=malformed_tool_use_exhausted)');
  assert.equal(claudeCanonicalError('invalid_request', 400, 'prompt_too_long', 'p'),
    'claude-code invalid_request (HTTP 400, terminal_reason=prompt_too_long): p');
  assert.equal(claudeCanonicalError('', 0, '', ''), 'claude-code error');
});

test('canonical errors match every phrase class and the 400-byte message bound byte for byte', opts, () => {
  const cases: [Parameters<typeof claudeCanonicalError>, string][] = [
    [['rate_limit', 0, '', 'm'], 'claude-code rate limit (429): m'],
    [['', 429, '', ''], 'claude-code rate limit (429) (HTTP 429)'],
    [['overloaded_error', 0, '', ''], 'claude-code overloaded (529)'],
    [['', 529, '', ''], 'claude-code overloaded (529) (HTTP 529)'],
    [['authentication_failed', 0, '', ''], 'claude-code authentication failed (401)'],
    [['oauth_org_not_allowed', 0, '', ''], 'claude-code authentication failed (401)'],
    [['account_on_hold', 0, '', ''], 'claude-code authentication failed (401)'],
    [['cloud_credential_error', 0, '', ''], 'claude-code authentication failed (401)'],
    [['', 401, '', ''], 'claude-code authentication failed (401) (HTTP 401)'],
    [['', 403, '', ''], 'claude-code authentication failed (401) (HTTP 403)'],
    [['billing_error', 0, '', ''], 'claude-code billing: credit balance too low'],
    [['', 402, '', ''], 'claude-code billing: credit balance too low (HTTP 402)'],
    [['', 0, '', 'Your Credit balance is too low'], 'claude-code billing: credit balance too low: Your Credit balance is too low'],
    [['model_not_found', 0, '', ''], 'claude-code model not found'],
    [['', 404, '', ''], 'claude-code model not found (HTTP 404)'],
    [['server_error', 0, '', ''], 'claude-code upstream connection dropped (HTTP 5xx)'],
    [['', 500, '', ''], 'claude-code upstream connection dropped (HTTP 5xx) (HTTP 500)'],
    [['', 599, '', ''], 'claude-code upstream connection dropped (HTTP 5xx) (HTTP 599)'],
    [['', 0, '', 'Server error mid-response'], 'claude-code upstream connection dropped (HTTP 5xx): Server error mid-response'],
    [['', 0, '', 'No response from API'], 'claude-code upstream connection dropped (HTTP 5xx): No response from API'],
    [['', 0, '', 'Connection error.'], 'claude-code upstream connection dropped (HTTP 5xx): Connection error.'],
    [['  RATE_LIMIT  ', 0, '', ''], 'claude-code rate limit (429)'],
    [['Odd_Category', 0, 'x', ''], 'claude-code odd_category (terminal_reason=x)'],
    [['', 0, 'prompt_too_long', '  spaced  '], 'claude-code prompt_too_long (terminal_reason=prompt_too_long): spaced'],
    [['', 600, '', ''], 'claude-code error (HTTP 600)'],
  ];
  for (const [args, want] of cases) assert.equal(claudeCanonicalError(...args), want, JSON.stringify(args));
  // The message is cut at 400 UTF-8 bytes; a split character leaves one U+FFFD per byte (Go's string, JSON-encoded).
  assert.equal(claudeCanonicalError('x', 0, '', 'a'.repeat(500)), `claude-code x: ${'a'.repeat(400)}`);
  assert.equal(claudeCanonicalError('x', 0, '', `${'a'.repeat(398)}你好`), `claude-code x: ${'a'.repeat(398)}\ufffd\ufffd`);
  assert.equal(claudeCanonicalError('x', 0, '', `${'a'.repeat(399)}😀`), `claude-code x: ${'a'.repeat(399)}\ufffd`);
  assert.equal(claudeCanonicalError('x', 0, '', `${'a'.repeat(397)}你`), `claude-code x: ${'a'.repeat(397)}你`);
});

test('TestClaudeResultReportsContextWindow (parse half: the windows come before the turn signal)', opts, () => {
  const sink = new RecSink();
  new ClaudeTranslator(sink).feed('{"type":"result","subtype":"success","is_error":false,"result":"ok","modelUsage":{"claude-model-x":{"contextWindow":200000}}}');
  assert.deepEqual(sink.log, ['context_window:claude-model-x:200000', 'turn_end:true:']);
  const two = new RecSink();
  new ClaudeTranslator(two).feed('{"type":"result","subtype":"success","is_error":false,"result":"ok","modelUsage":{"claude-model-x":{"inputTokens":10,"outputTokens":5,"contextWindow":200000},"claude-model-small":{"inputTokens":1,"contextWindow":0},"claude-model-odd":{"contextWindow":"big"}}}');
  assert.deepEqual(two.log, ['context_window:claude-model-x:200000', 'turn_end:true:']);
});

test('TestClaudeRealAgentCallReplay (parse half: one Agent call, its 3 inner records routed to it)', opts, () => {
  const rs = new RecSink();
  const tl = new ClaudeTranslator(rs);
  for (const line of readFixtureLines('claude-real-agent-call.jsonl')) tl.feed(line);
  let starts = 0;
  let active = 0;
  let agent = '';
  for (const s of rs.log) {
    if (s.startsWith('tool_start:Agent:')) starts++;
    else if (s.startsWith('tool_start:')) assert.fail(`an inner tool became a tool of the step: ${s}`);
    else if (s.startsWith('tool_active:')) {
      active++;
      agent = s.slice('tool_active:'.length);
    }
  }
  assert.equal(starts, 1);
  assert.equal(active, 3);
  assert.match(agent, /^toolu_/);
});

test('translator: blank lines are no record; Go-rejected field types are noise; the args are the raw JSON text', opts, () => {
  const rs = new RecSink();
  const tl = new ClaudeTranslator(rs);
  for (const line of ['', '   ', '\r', ' \u0085 ']) tl.feed(line);
  assert.deepEqual(rs.log, []);
  const cases: [string, string[]][] = [
    ['\ufeff{"type":"system","subtype":"init"}', ['noise']], // Go TrimSpace keeps a BOM: not JSON
    [' {"type":"system","subtype":"init"} ', ['alive', 'waiting']], // Go TrimSpace drops these
    ['null', ['noise']],
    ['[1]', ['noise']],
    ['{"type":7}', ['noise']],
    ['{"type":"result","subtype":"success","result":{"x":1}}', ['noise']],
    ['{"type":"result","subtype":"success","is_error":"no"}', ['noise']],
    ['{"type":"result","subtype":"success","errors":[1]}', ['noise']],
    ['{"type":"api_retry","error_status":1.5}', ['noise']],
    ['{"type":"assistant","message":[]}', ['noise']],
    ['{"type":"assistant","parent_tool_use_id":5}', ['noise']],
    ['{"type":"assistant","parent_tool_use_id":""}', ['alive']],
    ['{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"tool_use","id":"t","name":"Bash","input": { "command" : "ls" } }]}}',
      ['alive', 'tool_start:Bash:{ "command" : "ls" }']],
    ['{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t","name":"Bash"},{"type":"tool_use","id":"u","name":"Read","input":null}]}}',
      ['alive', 'tool_start:Bash:', 'tool_start:Read:null']],
    ['{"type":"result","subtype":"error_max_turns","errors":["a",null,"b"]}', ['turn_end:false:claude-code error_max_turns: a  b']],
    // duplicate keys: the last one's raw text, as Go's json.RawMessage keeps it
    ['{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t","name":"N","input":{"a":1},"input": {"b" : 2}}]}}',
      ['alive', 'tool_start:N:{"b" : 2}']],
  ];
  for (const [line, want] of cases) {
    const sink = new RecSink();
    new ClaudeTranslator(sink).feed(line);
    assert.deepEqual(sink.log, want, line);
  }
  const big = `{"type":"tool_execution_start","toolCallId":"c","toolName":"write","args":{"content":"${'工'.repeat(3000)}"}}`;
  const sink = new RecSink();
  new PiTranslator(sink).feed(big);
  const args = sink.log[0]!.slice('tool_start:write:'.length);
  assert.equal(Buffer.byteLength(args.replace(/\ufffd/g, 'x')), 8192);
  assert.ok(args.startsWith('{"content":"工工'));
});

test('decode: the normalized record view reads V\'s fields with V\'s tolerance', opts, () => {
  assert.equal(decodeClaude('  '), null);
  assert.equal(decodePi(''), null);
  const notJson = decodeClaude('Claude Code starting…');
  assert.equal(notJson?.json, false);
  assert.equal(notJson?.type, '');
  assert.deepEqual(notJson?.raw, {});
  const rec = decodeClaude('{"type":"stream_event","session_id":"s","event":{"type":"content_block_delta","index":2,"delta":{"type":"text_delta","text":"你好"}}}')!;
  assert.equal(rec.json, true);
  assert.equal(rec.session_id, 's');
  assert.equal(rec.event.type, 'content_block_delta');
  assert.equal(rec.event.index, 2);
  assert.equal(rec.event.deltaType, 'text_delta');
  assert.equal(rec.event.deltaText, '你好');
  const assistant = decodeClaude('{"type":"assistant","error":{"type":" overloaded ","message":" busy "},"message":{"id":"m","model":"x","usage":{"input_tokens":1},"content":[{"type":"text","text":"a"},7,{"type":"tool_use","id":"t","name":"N","input":{"a" : 1}}]}}')!;
  assert.deepEqual(assistant.error, { category: 'overloaded', message: 'busy' });
  assert.equal(assistant.message.id, 'm');
  assert.deepEqual(assistant.message.usage, { input_tokens: 1 });
  assert.equal(assistant.message.blocks.length, 3);
  assert.equal(assistant.message.blocks[1]!.type, '');
  assert.deepEqual(assistant.message.blocks[2]!.input, { a: 1 });
  assert.equal(assistant.message.blocks[2]!.inputText, '{"a" : 1}');
  const result = decodeClaude('{"type":"result","subtype":"success","is_error":"yes","errors":["a",2],"api_error_status":"429","modelUsage":[]}')!;
  assert.equal(result.isError, false);
  assert.deepEqual(result.errors, ['a']);
  assert.equal(result.apiErrorStatus, 0);
  assert.deepEqual(result.modelUsage, {});
  const pi = decodePi('{"type":"agent_end","willRetry":true,"messages":[{"role":"assistant","stopReason":"error","errorMessage":"e","model":"m","provider":"p","usage":{"input":1}},"x"]}')!;
  assert.equal(pi.willRetry, true);
  assert.equal(pi.messages.length, 2);
  assert.equal(pi.messages[0]!.errorMessage, 'e');
  assert.equal(pi.messages[0]!.provider, 'p');
  assert.deepEqual(pi.messages[0]!.usage, { input: 1 });
  assert.equal(pi.messages[1]!.role, '');
  const start = decodePi('{"type":"tool_execution_start","toolCallId":"c","toolName":"bash","args":{"command" :"ls"}}')!;
  assert.equal(start.argsText, '{"command" :"ls"}');
  assert.deepEqual(start.args, { command: 'ls' });
  const update = decodePi('{"type":"message_update","usage":{"input":3},"assistantMessageEvent":{"type":"text_delta","delta":"d"}}')!;
  assert.deepEqual(update.assistantEvent, { raw: { type: 'text_delta', delta: 'd' }, type: 'text_delta', delta: 'd' });
  assert.deepEqual(update.usage, { input: 3 });
});
