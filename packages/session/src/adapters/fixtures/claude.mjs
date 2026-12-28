#!/usr/bin/env node
// Deterministic Claude stream-json CLI. It never invokes a tool or a provider.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--version') {
  console.log('2.1.326 (Claude Code)');
  process.exit(0);
}
const catalog = [
  { value: 'opus', displayName: 'Claude Opus Fixture', resolvedModel: 'fixture-opus', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { value: 'sonnet', displayName: 'Claude Sonnet Fixture', resolvedModel: 'fixture-sonnet', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] },
  { value: 'haiku', displayName: 'Claude Haiku Fixture', resolvedModel: 'fixture-haiku', supportsEffort: false },
];
// What `initialize` reports as the commands (a description and a hint each) and each `init` as their names: a custom
// command added since the report has a name only, and one the session no longer has is in the report only. `clear` is
// one the host never offers (shared CLAUDE_COMMAND_EXCLUSIONS), `doctor` one only a terminal runs, as the init frame says.
const commands = [
  { name: 'compact', description: 'Clear conversation history but keep a summary in context', argumentHint: '<optional custom summarization instructions>' },
  { name: 'review', description: 'Review a pull request', argumentHint: '' },
  { name: 'deep-research', description: 'Deep research harness', argumentHint: '' },
  { name: 'retired', description: 'Only the report names it', argumentHint: '' },
  { name: 'clear', description: 'Start a new session with empty context', argumentHint: '[name]' },
  { name: 'doctor', description: 'Health-check the Claude Code setup', argumentHint: '' },
];
const slashCommands = { slash_commands: ['compact', 'review', 'deep-research', 'release-notes', 'clear', 'doctor'], skills: ['deep-research'],
  terminal_slash_commands: ['doctor'] };
if (args.includes('--no-session-persistence')) {
  assert.deepEqual(args, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--no-session-persistence', '--permission-prompts', 'none']);
  let reported = catalog;
  if (process.env.PF_STATION_CLAUDE_FIXTURE_DYNAMIC_CATALOG) {
    const { env } = JSON.parse(readFileSync(join(homedir(), '.claude', 'settings.json'), 'utf8'));
    if (env?.ANTHROPIC_BASE_URL && env.ANTHROPIC_AUTH_TOKEN) reported = [
      { value: 'gateway-reported', displayName: 'Gateway Fixture', resolvedModel: env.ANTHROPIC_AUTH_TOKEN, apiKey: env.ANTHROPIC_AUTH_TOKEN },
    ];
  }
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    const frame = JSON.parse(line);
    assert.equal(frame.type, 'control_request');
    assert.deepEqual(frame.request, { subtype: 'initialize' });
    console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: { models: reported, commands } } }));
  }
  process.exit(0);
}
const [mode, id] = args.slice(-2);
const modelArg = args.indexOf('--model');
const effortArg = args.indexOf('--effort');
const permissionArg = args.indexOf('--permission-mode');
// 设置 → Harness → 子代理 (claude-subagents.ts): `--settings <json>` with the subagent environment, or the tools turned off.
const settingsArg = args.indexOf('--settings');
const disallowArg = args.findIndex(arg => arg.startsWith('--disallowedTools'));
// SA3: `--agents <file>` with the compiled custom types.
const agentsArg = args.indexOf('--agents');
// FILELINK2: the host's session rules (adapters/session-rules.ts), once.
const rulesArg = args.indexOf('--append-system-prompt');
assert.equal(args.lastIndexOf('--append-system-prompt'), rulesArg);
if (disallowArg !== -1) assert.equal(args[disallowArg], '--disallowedTools=Agent,Workflow');
const stepMode = args.includes('--disable-slash-commands');
const valueOptions = ['--setting-sources', '--tools', '--allowedTools', '--permission-prompts', '--permission-prompt-tool', '--strict-mcp-config'];
const flagOptions = ['--safe-mode', '--disable-slash-commands'];
const optionIndices = new Set([
  ...[modelArg, effortArg, permissionArg, settingsArg, agentsArg, rulesArg].filter(index => index !== -1).flatMap(index => [index, index + 1]),
  ...valueOptions.flatMap(option => { const index = args.indexOf(option); return index === -1 ? [] : [index, index + 1]; }),
  ...flagOptions.map(option => args.indexOf(option)).filter(index => index !== -1),
  ...(disallowArg !== -1 ? [disallowArg] : []),
]);
// The workstation always names the mode its point compiles to (packages/session/src/access compileClaudeSession).
assert.ok(['default', 'acceptEdits', 'bypassPermissions', 'dontAsk'].includes(args[permissionArg + 1]));
const launchMode = args[permissionArg + 1];
// Each init frame echoes the mode and the tools, less those a bare-name or `prefix*` deny in --settings removes, as
// Claude does; PF_STATION_CLAUDE_FIXTURE_ECHO=tools keeps every tool, =mode echoes default whatever the launch said.
const deniedTools = settingsArg === -1 ? [] : JSON.parse(args[settingsArg + 1]).permissions?.deny ?? [];
const echoFault = process.env.PF_STATION_CLAUDE_FIXTURE_ECHO;
const echo = {
  permissionMode: echoFault === 'mode' ? 'default' : launchMode,
  tools: ['Agent', 'Bash', 'Edit', 'Glob', 'Grep', 'NotebookEdit', 'Read', 'WebFetch', 'WebSearch', 'Write', 'mcp__fixture__lookup']
    .filter(tool => echoFault === 'tools' || !deniedTools.some(rule => rule === tool || (rule.endsWith('*') && tool.startsWith(rule.slice(0, -1))))),
};
let selectedModel = catalog.find(model => model.value === args[modelArg + 1]);
let activeModel = selectedModel?.resolvedModel ?? 'fixture-model';
assert.deepEqual(args.slice(0, -2).filter((_, index) => !optionIndices.has(index)), [
  '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
]);
assert.ok(mode === '--resume' || mode === '--session-id');
if (effortArg !== -1) assert.ok(selectedModel?.supportedEffortLevels?.includes(args[effortArg + 1]));
const logPath = process.env.PF_STATION_CLAUDE_FIXTURE_LOG || process.env.CLAUDE_FIXTURE_LOG;
assert.ok(logPath);
// The default ~/.claude, or the directory of an account the workstation keeps; never one it inherited.
assert.match(process.env.CLAUDE_CONFIG_DIR ?? '/claude-accounts/', /\/claude-accounts\//);
assert.equal(process.env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG, '1');
assert.equal(Object.hasOwn(process.env, 'PI_CODING_AGENT_DIR'), false);
assert.equal(Object.hasOwn(process.env, 'CLAUDECODE'), false);
assert.equal(Object.hasOwn(process.env, 'PF_STATION_PASSWORD'), false);
const project = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects', 'opaque-fixture-project-name');
const transcript = join(project, `${id}.jsonl`);
const existed = existsSync(transcript);
assert.equal(mode === '--resume', existed);
const history = existed ? readFileSync(transcript, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
const log = entry => appendFileSync(logPath, `${JSON.stringify({ ...entry, pid: process.pid })}\n`);
log({ kind: 'launch', args, cwd: process.cwd(), resumedHistory: history, owner: process.env.PF_TEST_OWNER_NODE, path: process.env.PATH,
  compileCache: process.env.NODE_COMPILE_CACHE,
  session: process.env.PF_STATION_SESSION ?? null });

const emit = event => process.stdout.write(`${JSON.stringify({ session_id: id, ...event })}\r\n`);
const stream = event => emit({ type: 'stream_event', event, parent_tool_use_id: null });
const textFrame = text => ({ type: 'text', text });
let turn = 0;
let pending;
let prompt;
let promptUuid;
let nativeReplay;
let steerFixture;
const lifecycle = (uuid, state) => emit({ type: 'command_lifecycle', command_uuid: uuid, state });

function recording(name, promptFrame) {
  // Only the IDs supplied by the current test run differ from the recording.
  const root = join(process.env.PF_STATION_CLAUDE_FIXTURE_RECORDINGS, name);
  const jsonl = file => readFileSync(join(root, file), 'utf8').trim().split('\n').map(JSON.parse);
  const [first, second] = jsonl('stdin.jsonl');
  assert.deepEqual(promptFrame, { ...first, uuid: promptFrame.uuid });
  const frames = jsonl('stream.jsonl');
  const split = frames.findIndex(frame => frame.type === 'command_lifecycle' && frame.command_uuid === second.uuid);
  assert.ok(split > 0);
  const ids = new Map([[first.uuid, promptFrame.uuid]]);
  const replay = entries => {
    for (const frame of entries) {
      frame.session_id = id;
      if (frame.command_uuid) frame.command_uuid = ids.get(frame.command_uuid) ?? frame.command_uuid;
      if (frame.user_message_uuids) frame.user_message_uuids = frame.user_message_uuids.map(uuid => ids.get(uuid) ?? uuid);
      emit(frame);
    }
  };
  replay(frames.slice(0, split));
  return frame => {
    assert.notEqual(frame.uuid, promptFrame.uuid);
    assert.deepEqual(frame, { ...second, uuid: frame.uuid });
    ids.set(second.uuid, frame.uuid);
    replay(frames.slice(split));
  };
}

function steerResult(...ids) {
  emit({ type: 'result', subtype: 'success', user_message_uuids: ids, queued_turn_count: 0 });
}

function permission(requestId) {
  emit({ type: 'control_request', request_id: requestId, request: {
    subtype: 'can_use_tool', tool_name: 'Read', tool_use_id: `${requestId}-tool`, input: { file_path: 'fixture.txt' },
  } });
}

// Synthetic adversarial interleavings for UUID scoping, not CLI recordings.
function receiveSteer(frame) {
  const { base, steers, mode } = steerFixture;
  steers.push(frame.uuid);
  if (mode === 'delayed-start') {
    steers.push(frame.uuid);
    lifecycle(frame.uuid, 'queued');
    clearTimeout(steerFixture.timer);
    steerFixture.timer = setTimeout(() => {
      if (!steerFixture || steerFixture.mode !== 'delayed-start') return;
      const { base, steers: ids } = steerFixture;
      for (const id of ids) lifecycle(id, 'started');
      emit({ type: 'assistant', message: { content: [textFrame(`引导已处理：${ids.length}`)] } });
      steerResult(base, ...ids);
      lifecycle(base, 'completed');
      for (const id of ids) lifecycle(id, 'completed');
      steerFixture = undefined;
    }, 80);
    return true;
  }
  if (mode === 'browser-steer') {
    lifecycle(frame.uuid, 'queued');
    lifecycle(frame.uuid, 'started');
    emit({ type: 'assistant', message: { content: [textFrame(`引导已处理：${frame.message.content}`)] } });
    steerResult(base, frame.uuid);
    lifecycle(base, 'completed');
    lifecycle(frame.uuid, 'completed');
    steerFixture = undefined;
    return true;
  }
  if (mode === 'missing-steer-receipt') {
    lifecycle(randomUUID(), 'queued');
    emit({ type: 'control_response', response: { subtype: 'success', request_id: frame.uuid } });
    process.stdin.destroy();
    return false;
  }
  if (mode === 'missing-steer-attribution' || mode === 'missing-steer-completion') {
    lifecycle(frame.uuid, 'queued');
    lifecycle(frame.uuid, 'started');
    if (mode === 'missing-steer-attribution') {
      lifecycle(frame.uuid, 'completed');
      emit({ type: 'result', subtype: 'success' });
      return true;
    }
    steerResult(base, frame.uuid);
    lifecycle(base, 'completed');
    process.stdin.destroy();
    return false;
  }
  if (mode === 'interrupt-with-steer') {
    lifecycle(frame.uuid, 'queued');
    return true;
  }
  if (steers.length === 1) return true;
  lifecycle(steers[1], 'queued');
  permission('second-receipt');
  return true;
}

function splitDelta(text) {
  const line = Buffer.from(`${JSON.stringify({ type: 'stream_event', event: {
    type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text },
  }, session_id: id })}\r\n`);
  const boundary = line.indexOf(Buffer.from('你')) + 1;
  process.stdout.write(line.subarray(0, boundary));
  process.stdout.write(line.subarray(boundary));
}

function finish(text, authoritative = true) {
  stream({ type: 'message_start', message: { model: activeModel } });
  stream({ type: 'content_block_start', index: 2, content_block: textFrame('') });
  splitDelta('你好，');
  stream({ type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text } });
  emit({ type: 'assistant', parent_tool_use_id: 'subagent', message: { content: [textFrame('hidden subagent')] } });
  if (authoritative) emit({ type: 'assistant', message: { model: activeModel, content: [textFrame(`你好，${text}`)] } });
  stream({ type: 'content_block_stop', index: 2 });
  const replyUuid = randomUUID();
  const native = { cwd: process.cwd(), sessionId: id };
  const entries = [
    { ...native, uuid: promptUuid, parentUuid: history.at(-1)?.uuid ?? null, type: 'user', message: { role: 'user', content: prompt } },
    { ...native, uuid: replyUuid, parentUuid: promptUuid, type: 'assistant', message: { role: 'assistant', content: [textFrame(`你好，${text}`)] } },
  ];
  mkdirSync(project, { recursive: true });
  appendFileSync(transcript, entries.map(row => `${JSON.stringify(row)}\n`).join(''));
  history.push(...entries);
  emit({ type: 'result', subtype: 'success' });
}

// Claude's local_bash tasks (pi-web claude-adapter shellTask): a background Bash that ends within the turn, a Monitor
// that outlives it, and a foreground Bash, whose task is no background work.
function backgroundShell() {
  const assistant = content => emit({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', model: activeModel, content } });
  const user = content => emit({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null });
  const bash = { type: 'tool_use', id: 'toolu_bg_bash', name: 'Bash', input: { command: 'npm run build', run_in_background: true } };
  const monitor = { type: 'tool_use', id: 'toolu_monitor', name: 'Monitor', input: { command: 'tail -f build.log', description: '盯构建日志' } };
  const foreground = { type: 'tool_use', id: 'toolu_fg_bash', name: 'Bash', input: { command: 'ls' } };
  assistant([bash, monitor, foreground]);
  emit({ type: 'system', subtype: 'task_started', task_id: 'shell-build', tool_use_id: bash.id, task_type: 'local_bash', description: 'npm run build' });
  emit({ type: 'system', subtype: 'task_started', task_id: 'shell-monitor', tool_use_id: monitor.id, task_type: 'local_bash' });
  emit({ type: 'system', subtype: 'task_started', task_id: 'shell-ls', tool_use_id: foreground.id, task_type: 'local_bash' });
  user([{ type: 'tool_result', tool_use_id: bash.id, content: 'Command running in background with ID: shell-build' },
    { type: 'tool_result', tool_use_id: monitor.id, content: 'Monitoring.' }, { type: 'tool_result', tool_use_id: foreground.id, content: 'a.md' }]);
  emit({ type: 'system', subtype: 'task_notification', task_id: 'shell-ls', tool_use_id: foreground.id, status: 'completed' });
  emit({ type: 'system', subtype: 'task_notification', task_id: 'shell-build', tool_use_id: bash.id, status: 'completed' });
  finish('build started');
}

// Background work ends after the turn: claude follows it up with a turn of its own — task_notification frames, then an
// `init` with no user line before it, the reply and its result (pi-web claude-2.1.312/subagent, claude-sessions.md
// 「Follow-up turn」). A stopped task gets no follow-up of its own; a task ended before the next prompt is taken in by it.
// `holdMs`: the follow-up turn runs that long before its reply, so a test can address it while it runs.
function backgroundWake(holdMs = 0) {
  const assistant = content => emit({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', model: activeModel, content } });
  const user = content => emit({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null });
  const bash = { type: 'tool_use', id: 'toolu_wake_bash', name: 'Bash', input: { command: 'sleep 30 && echo done', run_in_background: true } };
  const agent = { type: 'tool_use', id: 'toolu_wake_agent', name: 'Agent', input: { description: '复核日志', prompt: 'Read the log.', run_in_background: true } };
  const stopped = { type: 'tool_use', id: 'toolu_wake_stopped', name: 'Bash', input: { command: 'tail -f x.log', run_in_background: true } };
  assistant([bash, agent, stopped]);
  emit({ type: 'system', subtype: 'task_started', task_id: 'wake-bash', tool_use_id: bash.id, task_type: 'local_bash', description: 'sleep then echo' });
  emit({ type: 'system', subtype: 'task_started', task_id: 'wake-agent', tool_use_id: agent.id, task_type: 'local_agent', description: '复核日志', is_backgrounded: true });
  emit({ type: 'system', subtype: 'task_started', task_id: 'wake-stopped', tool_use_id: stopped.id, task_type: 'local_bash' });
  user([{ type: 'tool_result', tool_use_id: bash.id, content: 'Command running in background with ID: wake-bash' },
    { type: 'tool_result', tool_use_id: agent.id, content: 'Async agent launched successfully.' },
    { type: 'tool_result', tool_use_id: stopped.id, content: 'Command running in background with ID: wake-stopped' }]);
  finish('后台任务已经启动');
  setTimeout(() => {
    emit({ type: 'system', subtype: 'task_updated', task_id: 'wake-stopped', patch: { status: 'killed' } });
    emit({ type: 'system', subtype: 'task_notification', task_id: 'wake-stopped', tool_use_id: stopped.id, status: 'stopped' });
    emit({ type: 'system', subtype: 'task_notification', task_id: 'wake-bash', tool_use_id: bash.id, status: 'completed', summary: 'sleep then echo' });
    emit({ type: 'system', subtype: 'task_notification', task_id: 'wake-agent', tool_use_id: agent.id, status: 'completed', summary: 'Agent "复核日志" finished' });
    emit({ type: 'system', subtype: 'init', model: activeModel, ...echo });
    stream({ type: 'message_start', message: { model: activeModel } });
    stream({ type: 'content_block_start', index: 0, content_block: textFrame('') });
    stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '后台任务跑完了' } });
    setTimeout(() => {
      assistant([textFrame('后台任务跑完了，输出是：done')]);
      stream({ type: 'content_block_stop', index: 0 });
      emit({ type: 'result', subtype: 'success', user_message_uuids: [] });
    }, holdMs);
  }, 50);
}

// Background work of the main session's and of a sub-agent's (#328): the main session runs a background Agent and a
// background Bash. The sub-agent's own background command reports at the top level, naming the sub-agent's call, as
// Claude sends it; the agent stops with that command still running, which Claude reports as `completed` with its reply
// as the summary, and wakes the main agent for it; the command ends, the agent runs again (task_started), ends, and its
// end comes twice.
function backgroundNoise() {
  const assistant = content => emit({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', model: activeModel, content } });
  const user = content => emit({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null });
  const agent = { type: 'tool_use', id: 'toolu_noise_agent', name: 'Agent', input: { description: '复核', prompt: 'Review.', run_in_background: true } };
  const bash = { type: 'tool_use', id: 'toolu_noise_bash', name: 'Bash', input: { command: 'make check', run_in_background: true } };
  const started = { type: 'system', subtype: 'task_started', task_id: 'noise-agent', tool_use_id: agent.id, task_type: 'local_agent',
    description: '复核', is_backgrounded: true };
  assistant([agent, bash]);
  emit(started);
  emit({ type: 'system', subtype: 'task_started', task_id: 'noise-bash', tool_use_id: bash.id, task_type: 'local_bash', description: 'make check' });
  user([{ type: 'tool_result', tool_use_id: agent.id, content: 'Async agent launched successfully.' },
    { type: 'tool_result', tool_use_id: bash.id, content: 'Command running in background with ID: noise-bash' }]);
  finish('已派出复核');
  setTimeout(() => {
    emit({ type: 'assistant', parent_tool_use_id: agent.id, message: { role: 'assistant', model: activeModel,
      content: [{ type: 'tool_use', id: 'toolu_sub_bash', name: 'Bash', input: { command: 'npm test', run_in_background: true } }] } });
    emit({ type: 'system', subtype: 'task_started', task_id: 'sub-bash', tool_use_id: 'toolu_sub_bash', task_type: 'local_bash', description: 'npm test',
      is_backgrounded: true });
    emit({ type: 'system', subtype: 'task_notification', task_id: 'noise-agent', tool_use_id: agent.id, status: 'completed',
      summary: '先看到这，等命令' });
    // Claude wakes the main agent for the wait all the same: a turn of its own, with nothing ended to note.
    emit({ type: 'system', subtype: 'init', model: activeModel, ...echo });
    assistant([textFrame('复核还在等它自己的命令')]);
    emit({ type: 'result', subtype: 'success', user_message_uuids: [] });
    emit({ type: 'system', subtype: 'task_notification', task_id: 'sub-bash', tool_use_id: 'toolu_sub_bash', status: 'completed', summary: 'npm test' });
    emit(started);
    for (let n = 0; n < 2; n++) {
      emit({ type: 'system', subtype: 'task_notification', task_id: 'noise-agent', tool_use_id: agent.id, status: 'completed', summary: 'Agent "复核" finished' });
    }
    emit({ type: 'system', subtype: 'task_notification', task_id: 'noise-bash', tool_use_id: bash.id, status: 'completed', summary: 'make check' });
    emit({ type: 'system', subtype: 'init', model: activeModel, ...echo });
    assistant([textFrame('都跑完了')]);
    emit({ type: 'result', subtype: 'success', user_message_uuids: [] });
  }, 50);
}

// A background Agent that starts two background commands of its own and stops to wait on them (claude 2.1.x): its own
// Bash calls in its frames, their tasks at the top level naming those calls, its `completed` with its reply as the summary, the
// level of live tasks without it; one command ends, then the agent runs again (task_started, frames), and ends.
// `stopped`: the main agent's TaskStop ends it as it waits; Claude 2.1.355 says so in its task_updated alone.
function subagentWaiting(stopped = false) {
  const assistant = (content, more = {}) => emit({ type: 'assistant', parent_tool_use_id: null, ...more, message: { role: 'assistant', model: activeModel, content } });
  const user = (content, more = {}) => emit({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, ...more });
  const agent = { type: 'tool_use', id: 'toolu_wait_agent', name: 'Agent', input: { description: '跑门禁', prompt: 'Run the gates.', run_in_background: true } };
  const started = { type: 'system', subtype: 'task_started', task_id: 'wait-agent', tool_use_id: agent.id, task_type: 'local_agent',
    description: '跑门禁', is_backgrounded: true };
  const level = tasks => emit({ type: 'system', subtype: 'background_tasks_changed', tasks });
  assistant([agent]);
  emit(started);
  user([{ type: 'tool_result', tool_use_id: agent.id, content: 'Async agent launched successfully.\nagentId: wait-agent' }]);
  finish('已派出门禁');
  setTimeout(() => {
    const child = { parent_tool_use_id: agent.id };
    const g2 = { type: 'tool_use', id: 'toolu_wait_g2', name: 'Bash', input: { command: 'run-g.sh G2', description: '跑 G2', run_in_background: true } };
    const g3 = { type: 'tool_use', id: 'toolu_wait_g3', name: 'Bash', input: { command: 'run-g.sh G3', run_in_background: true } };
    assistant([g2, g3], child);
    emit({ type: 'system', subtype: 'task_started', task_id: 'wait-g2', tool_use_id: g2.id, task_type: 'local_bash', description: 'run-g.sh G2', is_backgrounded: true });
    emit({ type: 'system', subtype: 'task_started', task_id: 'wait-g3', tool_use_id: g3.id, task_type: 'local_bash', description: 'run-g.sh G3', is_backgrounded: true });
    user([{ type: 'tool_result', tool_use_id: g2.id, content: 'Command running in background with ID: wait-g2' },
      { type: 'tool_result', tool_use_id: g3.id, content: 'Command running in background with ID: wait-g3' }], child);
    emit({ type: 'system', subtype: 'task_notification', task_id: 'wait-agent', tool_use_id: agent.id, status: 'completed',
      summary: '门禁在跑，等结果' });
    level([{ task_id: 'wait-g2', task_type: 'local_bash' }, { task_id: 'wait-g3', task_type: 'local_bash' }]);
    if (stopped) {
      const killed = id => emit({ type: 'system', subtype: 'task_updated', task_id: id, patch: { status: 'killed' } });
      killed('wait-agent');
      for (const [id, call] of [['wait-g2', g2], ['wait-g3', g3]]) {
        killed(id);
        emit({ type: 'system', subtype: 'task_notification', task_id: id, tool_use_id: call.id, status: 'stopped', summary: call.input.command });
      }
      level([]);
      return;
    }
    setTimeout(() => {
      emit({ type: 'system', subtype: 'task_notification', task_id: 'wait-g2', tool_use_id: g2.id, status: 'completed', summary: 'run-g.sh G2' });
      level([{ task_id: 'wait-g3', task_type: 'local_bash' }]);
      setTimeout(() => {
        emit({ type: 'system', subtype: 'task_notification', task_id: 'wait-g3', tool_use_id: g3.id, status: 'failed', summary: 'run-g.sh G3' });
        level([]);
        emit(started);
        assistant([textFrame('G2 过了，G3 红了')], child);
        emit({ type: 'system', subtype: 'task_notification', task_id: 'wait-agent', tool_use_id: agent.id, status: 'completed', summary: 'Agent "跑门禁" finished' });
        emit({ type: 'system', subtype: 'init', model: activeModel, ...echo });
        assistant([textFrame('门禁跑完了')]);
        emit({ type: 'result', subtype: 'success', user_message_uuids: [] });
      }, 60);
    }, 60);
  }, 50);
}

// A background Agent outlives the turn that launched it (claude 2.1.337 stream-json): its launch receipt ends the call,
// the turn ends, then — between turns — its own frames (parent_tool_use_id), a task_progress, its task_notification and
// the level of live background tasks (background_tasks_changed, REPLACE semantics) come, and Claude follows it up with a
// turn of its own. The task id is the agent id: Claude's sidecar `subagents/agent-<id>.jsonl` beside the transcript.
function backgroundAgentLate() {
  const assistant = (content, more = {}) => emit({ type: 'assistant', parent_tool_use_id: null, ...more, message: { role: 'assistant', model: activeModel, content } });
  const user = (content, more = {}) => emit({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, ...more });
  const agentId = 'a0f1e2d3c4b5a6978';
  const agent = { type: 'tool_use', id: 'toolu_late', name: 'Agent', input: { description: '夜间复核', prompt: 'Review the night build.', subagent_type: 'general-purpose' } };
  const level = tasks => emit({ type: 'system', subtype: 'background_tasks_changed', tasks });
  assistant([agent]);
  emit({ type: 'system', subtype: 'task_started', task_id: agentId, tool_use_id: agent.id, task_type: 'local_agent', description: '夜间复核',
    subagent_type: 'general-purpose', is_backgrounded: true, spawn_depth: 1 });
  level([{ task_id: agentId, task_type: 'local_agent', subagent_type: 'general-purpose', description: '夜间复核' }]);
  user([{ type: 'tool_result', tool_use_id: agent.id, content: `Async agent launched successfully.\nagentId: ${agentId}` }]);
  finish('已派出后台复核');
  setTimeout(() => {
    const child = { parent_tool_use_id: agent.id };
    assistant([{ type: 'tool_use', id: 'toolu_late_read', name: 'Read', input: { file_path: 'build.log' } }], child);
    user([{ type: 'tool_result', tool_use_id: 'toolu_late_read', content: 'ok' }], child);
    emit({ type: 'system', subtype: 'task_progress', task_id: agentId, tool_use_id: agent.id, description: 'Reading build.log',
      usage: { total_tokens: 10, tool_uses: 1, duration_ms: 5 } });
    emit({ type: 'system', subtype: 'task_notification', task_id: agentId, tool_use_id: agent.id, status: 'completed', output_file: '',
      summary: '复核完成：没有问题', usage: { total_tokens: 20, tool_uses: 3, duration_ms: 9 } });
    level([]);
    emit({ type: 'system', subtype: 'init', model: activeModel, ...echo });
    assistant([textFrame('后台复核做完了')]);
    emit({ type: 'result', subtype: 'success', user_message_uuids: [] });
  }, 50);
}

// A background Agent that ends, then the main agent's SendMessage wakes it (claude 2.1.322's relay recording, pi-web
// lib/__fixtures__/claude-2.1.322/relay): the resume's task_started, task_progress and task_notification carry the same
// task id and the SendMessage call's id, its sub-agent frames the Agent call's. A search in its turn and its text
// reply after it name the SendMessage call instead, with no agent id, as a later Claude was seen to.
const resumedAgentId = 'ab1c2d3e4f5a6b7c8';
function backgroundAgentResumed() {
  const assistant = (content, more = {}) => emit({ type: 'assistant', parent_tool_use_id: null, ...more, message: { role: 'assistant', model: activeModel, content } });
  const user = (content, more = {}) => emit({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, ...more });
  const agent = { type: 'tool_use', id: 'toolu_orig', name: 'Agent', input: { description: 'B1 SELFHOST plan lane', prompt: 'Plan the lane.', subagent_type: 'general-purpose' } };
  const level = tasks => emit({ type: 'system', subtype: 'background_tasks_changed', tasks });
  const listed = [{ task_id: resumedAgentId, task_type: 'local_agent', subagent_type: 'general-purpose', description: 'B1 SELFHOST plan lane' }];
  assistant([agent]);
  emit({ type: 'system', subtype: 'task_started', task_id: resumedAgentId, tool_use_id: agent.id, task_type: 'local_agent',
    description: 'B1 SELFHOST plan lane', subagent_type: 'general-purpose', is_backgrounded: true, spawn_depth: 1 });
  level(listed);
  user([{ type: 'tool_result', tool_use_id: agent.id, content: `Async agent launched successfully.\nagentId: ${resumedAgentId}` }]);
  finish('已派出');
  setTimeout(() => {
    const child = { parent_tool_use_id: agent.id, agent_id: resumedAgentId };
    assistant([{ type: 'tool_use', id: 'toolu_orig_read', name: 'Read', input: { file_path: 'plan.md' } }], child);
    user([{ type: 'tool_result', tool_use_id: 'toolu_orig_read', content: 'ok' }], child);
    assistant([textFrame('计划写在 plan.md 里')], child);
    emit({ type: 'system', subtype: 'task_notification', task_id: resumedAgentId, tool_use_id: agent.id, status: 'completed', output_file: '',
      summary: '计划写好了', usage: { total_tokens: 20, tool_uses: 1, duration_ms: 9 } });
    level([]);
    emit({ type: 'system', subtype: 'init', model: activeModel, ...echo });
    assistant([textFrame('计划已完成')]);
    emit({ type: 'result', subtype: 'success', user_message_uuids: [] });
  }, 30);
}

function sendMessageResume() {
  const assistant = (content, more = {}) => emit({ type: 'assistant', parent_tool_use_id: null, ...more, message: { role: 'assistant', model: activeModel, content } });
  const user = (content, more = {}) => emit({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, ...more });
  const send = { type: 'tool_use', id: 'toolu_send', name: 'SendMessage', input: { to: resumedAgentId, message: 'Read plan.md once more.' } };
  const level = tasks => emit({ type: 'system', subtype: 'background_tasks_changed', tasks });
  assistant([send]);
  level([{ task_id: resumedAgentId, task_type: 'local_agent', subagent_type: 'general-purpose', description: 'B1 SELFHOST plan lane' }]);
  emit({ type: 'system', subtype: 'task_started', task_id: resumedAgentId, tool_use_id: send.id, task_type: 'local_agent',
    description: 'B1 SELFHOST plan lane', subagent_type: 'general-purpose', is_backgrounded: true, spawn_depth: 1, prompt: send.input.message });
  user([{ type: 'tool_result', tool_use_id: send.id, content: JSON.stringify({ success: true, message: 'Resuming agent ab1c2d3', resumedAgentId }) }]);
  assistant([{ type: 'tool_use', id: 'toolu_again_read', name: 'Read', input: { file_path: 'plan.md' } }], { parent_tool_use_id: 'toolu_orig', agent_id: resumedAgentId });
  emit({ type: 'system', subtype: 'task_progress', task_id: resumedAgentId, tool_use_id: send.id, description: 'Reading plan.md',
    usage: { total_tokens: 30, tool_uses: 2, duration_ms: 12 } });
  user([{ type: 'tool_result', tool_use_id: 'toolu_again_read', content: 'ok' }], { parent_tool_use_id: 'toolu_orig', agent_id: resumedAgentId });
  assistant([{ type: 'tool_use', id: 'toolu_again_grep', name: 'Grep', input: { pattern: 'TODO' } }, textFrame('再搜一下 TODO')],
    { parent_tool_use_id: send.id });
  user([{ type: 'tool_result', tool_use_id: 'toolu_again_grep', content: 'none' }], { parent_tool_use_id: send.id });
  finish('已转达');
  setTimeout(() => {
    assistant([textFrame('又读了一遍，没有变化')], { parent_tool_use_id: send.id });
    emit({ type: 'system', subtype: 'task_updated', task_id: resumedAgentId, patch: { status: 'completed', end_time: Date.now() } });
    emit({ type: 'system', subtype: 'task_notification', task_id: resumedAgentId, tool_use_id: send.id, status: 'completed', output_file: '',
      summary: '计划没有变化', usage: { total_tokens: 40, tool_uses: 3, duration_ms: 20 } });
    level([]);
    emit({ type: 'system', subtype: 'init', model: activeModel, ...echo });
    assistant([textFrame('它又看了一遍')]);
    emit({ type: 'result', subtype: 'success', user_message_uuids: [] });
  }, 30);
}

// SendMessage wakes an agent this runtime never saw start (it ran under an earlier runtime of the session): the task
// events name the SendMessage call, a frame the Agent call this runtime does not know, every frame the agent's id.
function sendMessageUnknown() {
  const assistant = (content, more = {}) => emit({ type: 'assistant', parent_tool_use_id: null, ...more, message: { role: 'assistant', model: activeModel, content } });
  const user = (content, more = {}) => emit({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, ...more });
  const agentId = 'ac9d8e7f6a5b4c3d2';
  const send = { type: 'tool_use', id: 'toolu_send_unknown', name: 'SendMessage', input: { to: agentId, message: 'Look again.' } };
  const level = tasks => emit({ type: 'system', subtype: 'background_tasks_changed', tasks });
  assistant([send]);
  level([{ task_id: agentId, task_type: 'local_agent', subagent_type: 'general-purpose', description: '旧的复核' }]);
  emit({ type: 'system', subtype: 'task_started', task_id: agentId, tool_use_id: send.id, task_type: 'local_agent',
    description: '旧的复核', subagent_type: 'general-purpose', is_backgrounded: true, spawn_depth: 1, prompt: send.input.message });
  user([{ type: 'tool_result', tool_use_id: send.id, content: JSON.stringify({ success: true, message: 'Resuming agent ac9d8e7', resumedAgentId: agentId }) }]);
  assistant([{ type: 'tool_use', id: 'toolu_old_read', name: 'Read', input: { file_path: 'old.md' } }], { parent_tool_use_id: 'toolu_gone', agent_id: agentId });
  user([{ type: 'tool_result', tool_use_id: 'toolu_old_read', content: 'ok' }], { parent_tool_use_id: 'toolu_gone', agent_id: agentId });
  assistant([textFrame('先看旧记录')], { parent_tool_use_id: send.id, agent_id: agentId });
  finish('已转达');
  setTimeout(() => {
    emit({ type: 'system', subtype: 'task_notification', task_id: agentId, tool_use_id: send.id, status: 'completed', output_file: '',
      summary: '旧的复核做完了', usage: { total_tokens: 40, tool_uses: 5, duration_ms: 20 } });
    level([]);
    emit({ type: 'system', subtype: 'init', model: activeModel, ...echo });
    assistant([textFrame('它看完了')]);
    emit({ type: 'result', subtype: 'success', user_message_uuids: [] });
  }, 30);
}

// SendMessage to a background agent still running (Claude queues the message, no task event comes) and to no agent at
// all (an error result). A frame naming either call, with no agent id, came here too: neither call is a sub-agent.
function sendMessageRunning() {
  const assistant = (content, more = {}) => emit({ type: 'assistant', parent_tool_use_id: null, ...more, message: { role: 'assistant', model: activeModel, content } });
  const user = (content, more = {}) => emit({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, ...more });
  const agentId = 'ad1e2f3a4b5c6d7e8';
  const agent = { type: 'tool_use', id: 'toolu_run', name: 'Agent', input: { description: '长任务', prompt: 'Work long.', subagent_type: 'general-purpose' } };
  const level = tasks => emit({ type: 'system', subtype: 'background_tasks_changed', tasks });
  assistant([agent]);
  emit({ type: 'system', subtype: 'task_started', task_id: agentId, tool_use_id: agent.id, task_type: 'local_agent', description: '长任务',
    subagent_type: 'general-purpose', is_backgrounded: true, spawn_depth: 1 });
  level([{ task_id: agentId, task_type: 'local_agent', subagent_type: 'general-purpose', description: '长任务' }]);
  user([{ type: 'tool_result', tool_use_id: agent.id, content: `Async agent launched successfully.\nagentId: ${agentId}` }]);
  const send = { type: 'tool_use', id: 'toolu_send_running', name: 'SendMessage', input: { to: agentId, message: 'Also read queued.md.' } };
  assistant([send]);
  user([{ type: 'tool_result', tool_use_id: send.id, content: JSON.stringify({ success: true, message: `Message queued for delivery to ${agentId} at its next tool round.` }) }]);
  assistant([{ type: 'tool_use', id: 'toolu_queued_read', name: 'Read', input: { file_path: 'queued.md' } }], { parent_tool_use_id: send.id });
  user([{ type: 'tool_result', tool_use_id: 'toolu_queued_read', content: 'ok' }], { parent_tool_use_id: send.id });
  const nobody = { type: 'tool_use', id: 'toolu_send_nobody', name: 'SendMessage', input: { to: 'nobody', message: 'Hello?' } };
  assistant([nobody]);
  assistant([textFrame('stray')], { parent_tool_use_id: nobody.id });
  user([{ type: 'tool_result', tool_use_id: nobody.id, content: 'No agent named nobody', is_error: true }]);
  finish('已发出');
  setTimeout(() => {
    emit({ type: 'system', subtype: 'task_notification', task_id: agentId, tool_use_id: agent.id, status: 'completed', output_file: '',
      summary: '长任务做完了', usage: { total_tokens: 40, tool_uses: 1, duration_ms: 20 } });
    level([]);
    emit({ type: 'system', subtype: 'init', model: activeModel, ...echo });
    assistant([textFrame('长任务做完了')]);
    emit({ type: 'result', subtype: 'success', user_message_uuids: [] });
  }, 30);
}

// A background Bash whose end never comes as task_updated or task_notification: Claude drops it from the level of live
// background tasks (its process ended, or the bookend was lost: claude's SDK says to replace the set with each level).
function backgroundShellLevel() {
  const bash = { type: 'tool_use', id: 'toolu_level_bash', name: 'Bash', input: { command: 'make watch', run_in_background: true } };
  emit({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', model: activeModel, content: [bash] } });
  emit({ type: 'system', subtype: 'task_started', task_id: 'shell-level', tool_use_id: bash.id, task_type: 'local_bash', is_backgrounded: true });
  emit({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'shell-level', task_type: 'local_bash', description: 'make watch' }] });
  emit({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: bash.id, content: 'Command running in background with ID: shell-level' }] }, parent_tool_use_id: null });
  finish('watch started');
  setTimeout(() => emit({ type: 'system', subtype: 'background_tasks_changed', tasks: [] }), 50);
}

// A background Bash that runs until the host stops it (stop_task); get_task_output reads its tail (8 KiB at most).
function backgroundShellOutput() {
  const bash = { type: 'tool_use', id: 'toolu_out_bash', name: 'Bash', input: { command: 'npm run serve', run_in_background: true } };
  emit({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', model: activeModel, content: [bash] } });
  emit({ type: 'system', subtype: 'task_started', task_id: 'shell-out', tool_use_id: bash.id, task_type: 'local_bash', is_backgrounded: true });
  emit({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: bash.id, content: 'Command running in background with ID: shell-out' }] }, parent_tool_use_id: null });
  finish('serving');
}
const liveShells = new Set(['shell-out']);

// A foreground Agent call that holds the turn until the host moves it to the background (background_tasks with its
// tool_use_id), as claude 2.1.322 answers it: the level, the task's is_backgrounded, the answer, then the call's async
// receipt and the turn's end; the agent ends later on its own.
let foreground;
function foregroundAgent() {
  const agent = { type: 'tool_use', id: 'toolu_fg', name: 'Agent', input: { description: '长任务', prompt: 'Read every file.', subagent_type: 'general-purpose' } };
  emit({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', model: activeModel, content: [agent] } });
  emit({ type: 'system', subtype: 'task_started', task_id: 'af0e1d2c3b4a59687', tool_use_id: agent.id, task_type: 'local_agent', description: '长任务',
    subagent_type: 'general-purpose', is_backgrounded: false, spawn_depth: 1 });
  foreground = { taskId: 'af0e1d2c3b4a59687', toolUseId: agent.id };
}
function moveToBackground(requestId, toolUseId) {
  if (!foreground || foreground.toolUseId !== toolUseId) {
    emit({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: { backgrounded: false } } });
    return;
  }
  const { taskId } = foreground;
  foreground = undefined;
  const level = tasks => emit({ type: 'system', subtype: 'background_tasks_changed', tasks });
  level([{ task_id: taskId, task_type: 'local_agent', subagent_type: 'general-purpose', description: '长任务' }]);
  emit({ type: 'system', subtype: 'task_updated', task_id: taskId, patch: { is_backgrounded: true } });
  emit({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: { backgrounded: true } } });
  emit({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId,
    content: [textFrame(`Async agent launched successfully.\nagentId: ${taskId}`)] }] } });
  finish('转到后台了');
  setTimeout(() => {
    emit({ type: 'system', subtype: 'task_notification', task_id: taskId, tool_use_id: toolUseId, status: 'completed', output_file: '',
      summary: '长任务做完了', usage: { total_tokens: 40, tool_uses: 1, duration_ms: 20 } });
    level([]);
  }, 30);
}

/** Resolves once the file `name` is in the working directory: a test releases a held fixture by writing it. */
async function released(name) {
  while (!existsSync(join(process.cwd(), name))) {
    // Never released: the workstation closed the session.
    if (process.stdin.readableEnded || process.stdin.destroyed) process.exit(0);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

// `tool input stream`: a thinking block for 300 ms, then a Write call whose arguments arrive as Claude streams a long tool
// input — 32 input_json_delta frames over about 1.6 s — before its whole assistant frame; the call runs and the turn ends.
async function toolInputStream() {
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  stream({ type: 'message_start', message: { model: activeModel } });
  stream({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } });
  await pause(300);
  stream({ type: 'content_block_stop', index: 0 });
  const input = { file_path: 'big.md', content: 'x'.repeat(3000) };
  const write = { type: 'tool_use', id: 'toolu_stream', name: 'Write', input };
  stream({ type: 'content_block_start', index: 1, content_block: { ...write, input: {} } });
  const json = JSON.stringify(input);
  for (let at = 0; at < json.length; at += 100) {
    stream({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: json.slice(at, at + 100) } });
    await pause(50);
  }
  emit({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', model: activeModel, content: [write] } });
  stream({ type: 'content_block_stop', index: 1 });
  emit({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: write.id, content: 'written' }] }, parent_tool_use_id: null });
  emit({ type: 'result', subtype: 'success' });
}

// `thinking summary`: two requests as claude 2.1.337 streams them with display summarized — a thinking summary (two
// deltas and its signature, then its whole assistant frame with thinking_duration_ms) before the reply's text; then
// thinking before a Read call, with no text between.
function thinkingSummary() {
  const frameOf = (content, extra = {}) => ({ type: 'assistant', parent_tool_use_id: null, ...extra,
    message: { role: 'assistant', model: activeModel, content } });
  stream({ type: 'message_start', message: { model: activeModel } });
  stream({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } });
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '先看清单，' } });
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '再核对第三项。' } });
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'c2ln' } });
  emit(frameOf([{ type: 'thinking', thinking: '先看清单，再核对第三项。', signature: 'c2ln' }], { thinking_duration_ms: 2400, thinking_display: 'summarized' }));
  stream({ type: 'content_block_stop', index: 0 });
  stream({ type: 'content_block_start', index: 1, content_block: textFrame('') });
  stream({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '先读清单。' } });
  emit(frameOf([textFrame('先读清单。')]));
  stream({ type: 'content_block_stop', index: 1 });
  stream({ type: 'message_start', message: { model: activeModel } });
  stream({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } });
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '要读 checklist.md。' } });
  emit(frameOf([{ type: 'thinking', thinking: '要读 checklist.md。', signature: 'c2ln' }], { thinking_duration_ms: 800, thinking_display: 'summarized' }));
  stream({ type: 'content_block_stop', index: 0 });
  const read = { type: 'tool_use', id: 'toolu_think', name: 'Read', input: { file_path: 'checklist.md' } };
  emit(frameOf([read]));
  emit({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: read.id, content: 'ok' }] }, parent_tool_use_id: null });
  emit({ type: 'result', subtype: 'success' });
}

// `stream held`: a reply (a thinking block, then its text at index 1) stops mid-stream until `.fixture-release` appears;
// it ends, a Read call follows, and the turn holds again until `.fixture-release-2`. A test joins the session at each point.
async function streamHeld() {
  stream({ type: 'message_start', message: { model: activeModel } });
  stream({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } });
  stream({ type: 'content_block_stop', index: 0 });
  stream({ type: 'content_block_start', index: 1, content_block: textFrame('') });
  stream({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '前半段，' } });
  await released('.fixture-release');
  stream({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '后半段。' } });
  emit({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', model: activeModel, content: [textFrame('前半段，后半段。')] } });
  stream({ type: 'content_block_stop', index: 1 });
  const read = { type: 'tool_use', id: 'toolu_held', name: 'Read', input: { file_path: 'held.txt' } };
  emit({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', model: activeModel, content: [read] } });
  await released('.fixture-release-2');
  emit({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: read.id, content: 'held' }] }, parent_tool_use_id: null });
  emit({ type: 'result', subtype: 'success' });
}

// Shapes follow pi-web/lib/__fixtures__/claude-2.1.312/subagent and claude-2.1.319 (usage, modelUsage).
function subagentSequence() {
  const usage = (input, cached, output) => ({ input_tokens: input, cache_creation_input_tokens: 0, cache_read_input_tokens: cached, output_tokens: output });
  const assistant = (content, more = {}) => emit({ type: 'assistant', parent_tool_use_id: null, ...more,
    message: { role: 'assistant', model: activeModel, content, usage: usage(10, 1000, 5), ...more.message } });
  const user = (content, more = {}) => emit({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, ...more });
  const result = (id, content, flags) => ({ type: 'tool_result', tool_use_id: id, content, ...flags });
  const child = parent => ({ parent_tool_use_id: parent, agent_id: `agent-${parent}` });
  const foreground = { type: 'tool_use', id: 'toolu_agent', name: 'Agent', input: { description: '核对文案', prompt: 'Check the copy.', subagent_type: 'general-purpose' } };
  const background = { type: 'tool_use', id: 'toolu_bg', name: 'Agent', input: { description: '后台复核', prompt: 'Run the tests.', run_in_background: true } };
  const edit = { type: 'tool_use', id: 'toolu_edit', name: 'Edit', input: { file_path: 'notes.md', old_string: '# Notes\nold line\ntail', new_string: '# Notes\nnew line\ntail' } };
  const write = { type: 'tool_use', id: 'toolu_write', name: 'Write', input: { file_path: 'new.md', content: 'first\nsecond\n' } };
  const failed = { type: 'tool_use', id: 'toolu_failed', name: 'Edit', input: { file_path: 'missing.md', old_string: 'a', new_string: 'b' } };
  assistant([foreground, background]);
  emit({ type: 'system', subtype: 'task_started', task_id: 'bg-task', tool_use_id: background.id, task_type: 'local_agent', is_backgrounded: true });
  user([result(background.id, 'Async agent launched successfully.')]);
  assistant([{ type: 'tool_use', id: 'toolu_child_read', name: 'Read', input: { file_path: 'copy.md' } }], { ...child(foreground.id), message: { usage: usage(999, 99999, 9) } });
  user([result('toolu_child_read', 'copy')], child(foreground.id));
  assistant([{ type: 'text', text: 'Copy is consistent.' }], child(foreground.id));
  assistant([{ type: 'tool_use', id: 'toolu_child_bash', name: 'Bash', input: { command: 'npm test', env: { TOKEN: 'never-projected' } } }], child(background.id));
  user([result('toolu_child_bash', 'exit 1', { is_error: true })], child(background.id));
  emit({ type: 'system', subtype: 'task_notification', task_id: 'bg-task', tool_use_id: background.id, status: 'failed', summary: 'Tests failed.', usage: { tool_uses: 1 } });
  user([result(foreground.id, 'Report: copy is consistent.')]);
  assistant([edit, write, failed], { message: { usage: usage(20, 1500, 30) } });
  user([result(edit.id, 'The file notes.md has been updated.'), result(write.id, 'File created.'), result(failed.id, 'String not found', { is_error: true })]);
  emit({ type: 'result', subtype: 'success', modelUsage: { [activeModel]: { contextWindow: 200000 }, 'fixture-other': { contextWindow: 1 } } });
}

// Shapes follow claude 2.1.326 and 2.1.329 stream-json: the assistant frame carries a placeholder output count and
// message_delta the real one; modelUsage and total_cost_usd are the session's totals, so each turn reports them grown.
let usageTurns = 0;
function usageTurn() {
  usageTurns += 1;
  const messageId = `msg_fixture_${usageTurns}`;
  const usage = { input_tokens: 100, cache_creation_input_tokens: 2000, cache_read_input_tokens: 3000 };
  emit({ type: 'system', subtype: 'init', model: activeModel, claude_code_version: '2.1.326', ...echo });
  stream({ type: 'message_start', message: { id: messageId, model: activeModel, usage: { ...usage, output_tokens: 1 } } });
  emit({ type: 'assistant', parent_tool_use_id: null, message: {
    id: messageId, model: activeModel, content: [textFrame('统计')], usage: { ...usage, output_tokens: 1 },
  } });
  stream({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 50 } });
  emit({ type: 'result', subtype: 'success', total_cost_usd: 0.00945 * usageTurns, modelUsage: { [activeModel]: {
    inputTokens: 100 * usageTurns, outputTokens: 50 * usageTurns, cacheReadInputTokens: 3000 * usageTurns,
    cacheCreationInputTokens: 2000 * usageTurns, costUSD: 0.00945 * usageTurns, contextWindow: 200000,
  } } });
}

// get_context_usage { detail: 'summary' } as 2.1.326 answers it (memoryFiles keeps its paths; the adapter drops them).
function contextUsageReply(requestId) {
  const mode = process.env.PF_STATION_CLAUDE_FIXTURE_USAGE;
  if (mode === 'silent') return;
  if (mode === 'error') {
    emit({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error: 'fixture usage refused' } });
    return;
  }
  emit({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: {
    categories: [
      { id: 'system_prompt', name: 'System prompt', tokens: 7105, color: 'promptBorder', kind: 'used' },
      { id: 'system_tools', name: 'System tools', tokens: 11317, color: 'inactive', kind: 'used' },
      { id: 'system_tools_deferred', name: 'System tools (deferred)', tokens: 11946, color: 'inactive', isDeferred: true, kind: 'deferred' },
      { id: 'memory_files', name: 'Memory files', tokens: 1793, color: 'claude', kind: 'used' },
      { id: 'free_space', name: 'Free space', tokens: 177823, color: 'promptBorder', kind: 'free' },
    ],
    totalTokens: 22177, maxTokens: 200000, percentage: 11, model: activeModel, autoCompactThreshold: 167000, isAutoCompactEnabled: true,
    memoryFiles: [{ path: '/fixture-home/.claude/CLAUDE.md', type: 'User', tokens: 1793 }],
    apiUsage: { input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 2000, cache_read_input_tokens: 3000 },
  } } });
}

function toolSequence() {
  const a = { type: 'tool_use', id: 'toolu_a', name: 'Read', input: { file_path: 'fixture.txt' } };
  const b = { type: 'tool_use', id: 'toolu_b', name: 'Read', input: { file_path: 'missing.txt' } };
  const task = { type: 'tool_use', id: 'toolu_task', name: 'Agent', input: {} };
  const denied = { type: 'tool_use', id: 'toolu_denied', name: 'Read', input: {} };
  const blocked = { type: 'tool_use', id: 'toolu_blocked', name: 'Read', input: {} };
  const missing = { type: 'tool_use', id: 'toolu_incomplete', name: 'Read', input: {} };
  const oversized = '工具🧰\n"'.repeat(3000);
  const assistant = (...content) => emit({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content } });
  const user = (content, more = {}) => emit({ type: 'user', message: { role: 'user', content }, ...more });
  const result = (call, content, flags) => ({ type: 'tool_result', tool_use_id: call.id, content, ...flags });
  stream({ type: 'message_start', message: { model: 'fixture-model' } });
  stream({ type: 'content_block_start', index: 0, content_block: { ...a, input: {} } });
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"file_path":"fixture.txt"}' } });
  assistant(a, b);
  stream({ type: 'content_block_stop', index: 0 });
  assistant(a, task, denied, blocked, missing);
  emit({ type: 'tool_progress', tool_use_id: a.id, tool_name: a.name, elapsed_time_seconds: 2.5, parent_tool_use_id: null });
  emit({ type: 'system', subtype: 'task_progress', tool_use_id: task.id, last_tool_name: 'Read', description: oversized });
  user([result(a, 'child output')], { parent_tool_use_id: task.id });
  user([result(a, 'replayed output')], { isReplay: true });
  user([result(b, 'not found', { is_error: true }), result(a, [textFrame(oversized)])]);
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'fixture' } };
  user([result(a, 'duplicate output'), result(task, [textFrame('done'), image])]);
  emit({ type: 'system', subtype: 'permission_denied', tool_use_id: blocked.id, tool_name: blocked.name, decision_reason_type: 'rule' });
  user([result(blocked, 'permission denied', { is_error: true })]);
  emit({ type: 'tool_progress', tool_use_id: a.id, tool_name: a.name, elapsed_time_seconds: 3, parent_tool_use_id: null });
  emit({ type: 'result', subtype: 'success', permission_denials: [{ tool_name: denied.name, tool_use_id: denied.id }] });
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const frame = JSON.parse(line);
  // The session's one thinking request and its one initialize go in records of their own: the tests that compare the
  // stdin frames compare the turns' frames.
  log({ kind: { set_max_thinking_tokens: 'thinking', initialize: 'initialize' }[frame.request?.subtype] ?? 'stdin', frame });
  if (frame.type === 'user') {
    assert.equal(frame.message.role, 'user');
    assert.match(frame.uuid, /^[\da-f-]{36}$/i);
    if (nativeReplay) {
      nativeReplay(frame);
      nativeReplay = undefined;
      continue;
    }
    if (steerFixture) {
      if (!receiveSteer(frame)) break;
      continue;
    }
    prompt = frame.message.content;
    promptUuid = frame.uuid;
    turn += 1;
    if (turn === 1 && process.env.PF_STATION_CLAUDE_FIXTURE_REPLAY) {
      nativeReplay = recording(process.env.PF_STATION_CLAUDE_FIXTURE_REPLAY, frame);
      continue;
    }
    if (prompt === 'delayed start' || process.env.PF_STATION_CLAUDE_FIXTURE_DELAYED === '1' || process.env.CLAUDE_FIXTURE_DELAYED === '1') {
      steerFixture = { mode: 'delayed-start', base: frame.uuid, steers: [] };
      lifecycle(frame.uuid, 'queued');
      emit({ type: 'system', subtype: 'init', ...echo });
      setTimeout(() => {
        if (steerFixture?.mode === 'delayed-start' && steerFixture.base === frame.uuid) lifecycle(frame.uuid, 'started');
      }, 60);
      setTimeout(() => {
        if (steerFixture?.mode === 'delayed-start' && steerFixture.base === frame.uuid) {
          finish('delayed done');
          steerFixture = undefined;
        }
      }, 1500);
      continue;
    }
    if (['browser-steer', 'parallel-steers', 'interrupt-with-steer', 'missing-steer-attribution', 'missing-steer-receipt', 'missing-steer-completion'].includes(prompt)) {
      steerFixture = { mode: prompt, base: frame.uuid, steers: [] };
      lifecycle(frame.uuid, 'queued');
      lifecycle(frame.uuid, 'started');
      emit({ type: 'system', subtype: 'init', ...echo });
      if (prompt !== 'browser-steer') permission('before-steer');
      continue;
    }
    if (turn === 1) emit({ type: 'system', subtype: 'init', model: activeModel, ...slashCommands, ...echo });
    if (Array.isArray(prompt)) {
      finish(`received ${prompt.filter(block => block.type === 'image').length} image(s)`);
      continue;
    }
    assert.equal(typeof prompt, 'string');
    if (prompt === 'exit') {
      process.stderr.write('fixture stderr: invalid credential\n');
      process.exitCode = 17;
      process.stdin.destroy();
      break;
    }
    if (prompt === 'tool sequence') {
      toolSequence();
      continue;
    }
    if (prompt === 'image tool') {
      // A Read of a picture: Claude's tool_result carries it as a base64 image block (a URL one is no bytes of ours).
      const read = { type: 'tool_use', id: 'toolu_image', name: 'Read', input: { file_path: 'shot.png' } };
      emit({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [read] } });
      emit({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: read.id, content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: process.env.PF_STATION_CLAUDE_FIXTURE_IMAGE } },
        { type: 'image', source: { type: 'url', url: 'https://example.invalid/shot.png' } },
      ] }] } });
      finish('looked');
      continue;
    }
    if (prompt === 'subagent sequence') {
      subagentSequence();
      continue;
    }
    if (prompt === 'background shell') {
      backgroundShell();
      continue;
    }
    if (prompt === 'foreground agent') {
      foregroundAgent();
      continue;
    }
    if (prompt === 'tool input stream') {
      void toolInputStream();
      continue;
    }
    if (prompt === 'subagent waiting' || prompt === 'subagent waiting stopped') {
      subagentWaiting(prompt.endsWith('stopped'));
      continue;
    }
    if (prompt === 'thinking summary') {
      thinkingSummary();
      continue;
    }
    if (prompt === 'stream held') {
      void streamHeld();
      continue;
    }
    if (prompt === 'background wake' || prompt === 'background wake held') {
      backgroundWake(prompt === 'background wake held' ? 400 : 0);
      continue;
    }
    if (prompt === 'compact boundary') {
      // Claude compacted the context within the turn (auto-compaction): its boundary frame, then the turn goes on.
      emit({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 180000 } });
      finish('压缩后继续');
      continue;
    }
    if (prompt === 'background noise') {
      backgroundNoise();
      continue;
    }
    if (prompt === 'background agent late') {
      backgroundAgentLate();
      continue;
    }
    if (prompt === 'background agent resumed') {
      backgroundAgentResumed();
      continue;
    }
    if (prompt === 'send message running') {
      sendMessageRunning();
      continue;
    }
    if (prompt === 'send message unknown') {
      sendMessageUnknown();
      continue;
    }
    if (prompt === 'send message resume') {
      sendMessageResume();
      continue;
    }
    if (prompt === 'background shell level') {
      backgroundShellLevel();
      continue;
    }
    if (prompt === 'background shell output') {
      backgroundShellOutput();
      continue;
    }
    if (prompt === 'background shell done') {
      emit({ type: 'system', subtype: 'task_notification', task_id: 'shell-monitor', tool_use_id: 'toolu_monitor', status: 'killed' });
      finish('monitor stopped');
      continue;
    }
    if (prompt === 'usage stats') {
      usageTurn();
      continue;
    }
    if (prompt === 'after tool sequence') {
      emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_incomplete', content: 'stale output' }] } });
      finish('next turn');
      continue;
    }
    if (prompt === 'error') {
      emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['fixture result error'] });
      continue;
    }
    if (['approve', 'suppress', 'withdraw', 'unsafe-suggestion', 'question', 'subagent-approve'].includes(prompt)) {
      pending = `native-${turn}`;
      const isQuestion = prompt === 'question';
      // A sub-agent's call asks: its request names the agent (agent_id, its task id).
      const fromAgent = prompt === 'subagent-approve' ? 'agent-lint' : undefined;
      if (fromAgent) {
        const call = { type: 'tool_use', id: 'toolu_lint', name: 'Agent', input: { description: '检查代码风格', prompt: 'Run the linter.' } };
        emit({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', model: activeModel, content: [call] } });
        emit({ type: 'system', subtype: 'task_started', task_id: fromAgent, tool_use_id: call.id, task_type: 'local_agent',
          description: '检查代码风格', subagent_type: 'general-purpose' });
      }
      const request = {
        subtype: 'can_use_tool', tool_name: isQuestion ? 'AskUserQuestion' : 'Read', tool_use_id: `tool-${turn}`,
        input: isQuestion ? { questions: [
          { question: 'Pick one?', header: 'Choice', options: [{ label: 'A', description: 'Alpha' }] },
          { question: 'Pick several?', multiSelect: true, options: [{ label: 'X' }, { label: 'Y' }] },
          { question: 'Custom choice?', options: [{ label: 'Z' }] },
        ] } : { file_path: 'fixture.txt' },
        ...(fromAgent && { agent_id: fromAgent }),
        suppress_always_allow_rule: prompt === 'suppress',
        permission_suggestions: prompt === 'unsafe-suggestion'
          ? [{ type: 'setMode', mode: 'bypassPermissions', destination: 'localSettings' }]
          : [{ type: 'addRules', behavior: 'allow', rules: [{ toolName: 'Read', ruleContent: 'fixture.txt' }], destination: 'localSettings' },
            { type: 'addDirectories', directories: ['/extra'], destination: 'localSettings' }],
      };
      emit({ type: 'control_request', request_id: pending, request });
      if (prompt === 'withdraw') {
        emit({ type: 'control_cancel_request', request_id: pending });
        pending = undefined;
        finish('withdrawn');
      }
      continue;
    }
    if (prompt === 'synthetic') {
      // What Claude writes when the API fails (a 529, say): a reply it made up itself, model <synthetic>, counting nothing.
      emit({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_synthetic', model: '<synthetic>', role: 'assistant',
        content: [textFrame('API Error: 529 overloaded')],
        usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } });
      emit({ type: 'result', subtype: 'success', is_error: true, result: 'API Error: 529 overloaded' });
      continue;
    }
    if (prompt === 'retried') {
      // Claude 2.1.355 calls the API again after a failure, one frame before each wait.
      for (const attempt of [1, 2]) emit({ type: 'system', subtype: 'api_retry', attempt, max_retries: 10, retry_delay_ms: 559, error_status: 503,
        error: 'server_error' });
      finish('重试后好了');
      continue;
    }
    if (prompt === 'linger') {
      // A process that outlives its stdin and ignores SIGTERM: closing it ends with SIGKILL.
      process.on('SIGTERM', () => {});
      setInterval(() => {}, 1000);
      finish('lingering');
      continue;
    }
    if (prompt.startsWith('timers ')) {
      // The Stop hook the host registered, called as the turn ends with the session's timers (the words after `timers`);
      // the turn ends once the host answers it.
      pending = `stop-${turn}`;
      emit({ type: 'control_request', request_id: pending, request: { subtype: 'hook_callback', callback_id: 'crons',
        input: { hook_event_name: 'Stop', stop_hook_active: false, background_tasks: [], session_crons: JSON.parse(prompt.slice(7)) } } });
      continue;
    }
    if (prompt === 'permission-drift') emit({ type: 'system', subtype: 'status', permissionMode: 'plan' });
    if (prompt === 'permission-background') emit({ type: 'system', subtype: 'task_started', task_id: 'background-1', is_backgrounded: true });
    if (prompt === 'permission-background-done') emit({ type: 'system', subtype: 'task_notification', task_id: 'background-1', status: 'completed' });
    if (prompt === 'recall') finish(`remembered ${history[0]?.message.content ?? 'nothing'}`, false);
    else finish(`echo ${prompt}`);
  } else if (frame.type === 'control_response') {
    if (steerFixture) {
      const { base, steers: [first, second] } = steerFixture;
      const { request_id, response } = frame.response;
      assert.equal(response.toolUseID, `${request_id}-tool`);
      if (request_id === 'second-receipt') {
        lifecycle(first, 'queued');
        lifecycle(second, 'started');
        lifecycle(second, 'completed');
        steerResult(base, second);
        lifecycle(base, 'completed');
        lifecycle(first, 'started');
        emit({ type: 'system', subtype: 'init', ...echo });
        permission('after-first-result');
      } else {
        assert.equal(request_id, 'after-first-result');
        steerResult(first);
        lifecycle(first, 'completed');
        steerFixture = undefined;
      }
      continue;
    }
    assert.equal(frame.response.request_id, pending);
    assert.equal(frame.response.subtype, 'success');
    if (pending === `stop-${turn}`) {
      assert.deepEqual(frame.response.response, {});
      pending = undefined;
      finish('timers told');
      continue;
    }
    assert.equal(frame.response.response.toolUseID, `tool-${turn}`);
    pending = undefined;
    finish(frame.response.response.behavior);
  } else if (frame.type === 'control_request') {
    if (frame.request.subtype === 'set_permission_mode') {
      assert.deepEqual(frame.request, { subtype: 'set_permission_mode', mode: launchMode });
      const behavior = process.env.PF_STATION_CLAUDE_FIXTURE_PERMISSION;
      const reply = (request_id, response, session_id = id) => emit({ type: 'control_response', session_id, response: {
        request_id, subtype: 'success', response,
      } });
      reply(randomUUID(), { mode: launchMode });
      reply(frame.request_id, { mode: launchMode }, randomUUID());
      if (behavior === 'missing') continue;
      if (behavior === 'refuse') {
        emit({ type: 'control_response', response: { request_id: frame.request_id, subtype: 'error', error: 'Mode refused' } });
      } else {
        reply(frame.request_id, behavior === 'mismatch' ? { mode: 'plan' } : behavior === 'no-echo' ? {} : { mode: launchMode });
      }
      continue;
    }
    if (frame.request.subtype === 'set_model') {
      const selected = catalog.find(model => model.value === frame.request.model);
      if (selected) {
        selectedModel = selected;
        activeModel = selected.resolvedModel;
      }
      emit({ type: 'control_response', response: { subtype: selected ? 'success' : 'error', request_id: frame.request_id,
        ...(selected ? { response: { model: activeModel } } : { error: 'Model refused' }) } });
      continue;
    }
    if (frame.request.subtype === 'get_context_usage') {
      assert.deepEqual(frame.request, { subtype: 'get_context_usage', detail: 'summary' });
      contextUsageReply(frame.request_id);
      continue;
    }
    // get_task_output / stop_task as claude 2.1.337 answers them: the tail of a shell task's output; a stop that Claude
    // settles with the task's own task_updated and task_notification.
    if (frame.request.subtype === 'get_task_output') {
      assert.deepEqual(Object.keys(frame.request).sort(), ['subtype', 'task_id']);
      const known = frame.request.task_id === 'shell-out';
      emit({ type: 'control_response', response: known
        ? { subtype: 'success', request_id: frame.request_id, response: { output: 'listening on :8080\nGET / 200\n', total_bytes: 9000, truncated: true } }
        : { subtype: 'error', request_id: frame.request_id, error: `No task ${frame.request.task_id}` } });
      continue;
    }
    if (frame.request.subtype === 'background_tasks') {
      assert.deepEqual(Object.keys(frame.request).sort(), ['subtype', 'tool_use_id']);
      moveToBackground(frame.request_id, frame.request.tool_use_id);
      continue;
    }
    if (frame.request.subtype === 'stop_task') {
      assert.deepEqual(Object.keys(frame.request).sort(), ['subtype', 'task_id']);
      const taskId = frame.request.task_id;
      if (!liveShells.delete(taskId)) {
        emit({ type: 'control_response', response: { subtype: 'error', request_id: frame.request_id, error: `No running task ${taskId}` } });
        continue;
      }
      emit({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id } });
      emit({ type: 'system', subtype: 'task_updated', task_id: taskId, patch: { status: 'killed', end_time: Date.now() } });
      emit({ type: 'system', subtype: 'task_notification', task_id: taskId, tool_use_id: 'toolu_out_bash', status: 'stopped', output_file: '', summary: '' });
      continue;
    }
    // The session's thinking display, as claude 2.1.337 takes it (set_max_thinking_tokens with only thinking_display);
    // PF_STATION_CLAUDE_FIXTURE_THINKING=refuse answers as a release that does not know the request.
    if (frame.request.subtype === 'set_max_thinking_tokens') {
      assert.deepEqual(frame.request, { subtype: 'set_max_thinking_tokens', thinking_display: 'summarized' });
      const refused = process.env.PF_STATION_CLAUDE_FIXTURE_THINKING === 'refuse';
      emit({ type: 'control_response', response: refused
        ? { subtype: 'error', request_id: frame.request_id, error: 'Unsupported control request subtype: set_max_thinking_tokens' }
        : { subtype: 'success', request_id: frame.request_id } });
      continue;
    }
    // The session's hooks, and the timers a resumed session still has (PF_STATION_CLAUDE_FIXTURE_TIMERS, a JSON list) as
    // claude 2.1.355 gives them in its reply; `refuse` answers as a release that does not take the request.
    if (frame.request.subtype === 'initialize') {
      const timers = process.env.PF_STATION_CLAUDE_FIXTURE_TIMERS || '[]';
      emit({ type: 'control_response', response: timers === 'refuse'
        ? { subtype: 'error', request_id: frame.request_id, error: 'Already initialized' }
        : { subtype: 'success', request_id: frame.request_id, response: { commands, models: catalog,
          work_in_flight: { session_cron_list: JSON.parse(timers) } } } });
      continue;
    }
    if (frame.request.subtype === 'apply_flag_settings') {
      const allowed = selectedModel?.supportedEffortLevels?.includes(frame.request.settings?.effortLevel);
      emit({ type: 'control_response', response: { subtype: allowed ? 'success' : 'error', request_id: frame.request_id } });
      continue;
    }
    assert.deepEqual(frame.request, { subtype: 'interrupt', spare_background_tasks: true });
    if (steerFixture?.mode === 'interrupt-with-steer') {
      const { base, steers: [queued] } = steerFixture;
      emit({ type: 'control_cancel_request', request_id: 'before-steer' });
      emit({ type: 'control_response', response: { subtype: 'success', request_id: 'before-steer' } });
      steerResult(base);
      lifecycle(base, 'completed');
      emit({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: { still_queued: [] } } });
      lifecycle(queued, 'started');
      continue;
    }
    // Model a CLI that omits control_cancel_request on interrupt.
    assert.ok(pending);
    pending = undefined;
    emit({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id } });
    emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['interrupted'] });
  } else {
    assert.fail(`unexpected stdin frame ${frame.type}`);
  }
}
