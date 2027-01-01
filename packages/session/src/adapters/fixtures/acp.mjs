#!/usr/bin/env node
import { appendFileSync, closeSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export function acpConfig(argv = process.argv.slice(2), env = process.env) {
  const flags = new Map(argv.map(arg => arg.replace(/^--/, '').split(/=/)));
  const flag = name => flags.has(name) ? (flags.get(name) || '1') : undefined;
  const resumeMode = flags.has('no-resume-cap') ? 'none' : (flag('resume-cap') ?? env.S4_ACP_FIXTURE_RESUME_CAP ?? 'true');
  return {
    log: env.S4_ACP_FIXTURE_LOG,
    scenario: flag('scenario') ?? env.S4_ACP_FIXTURE_SCENARIO ?? '',
    resume: flag('resume') ?? env.S4_ACP_FIXTURE_RESUME ?? 'ok',
    protocol: Number(flag('protocol') ?? env.S4_ACP_FIXTURE_PROTOCOL ?? '1'),
    initError: flag('init-error') ?? env.S4_ACP_FIXTURE_INIT_ERROR ?? '',
    resumeCap: resumeMode === 'object' ? {} : !['0', 'false', 'no', 'none', ''].includes(String(resumeMode)),
    models: !flags.has('no-models') && env.S4_ACP_FIXTURE_NO_MODELS !== '1',
    cleanupExit: Number(env.S4_ACP_FIXTURE_CLEANUP_EXIT ?? '0'),
    cleanupHang: env.S4_ACP_FIXTURE_CLEANUP_HANG === '1',
    cleanupDelayMs: Number(env.S4_ACP_FIXTURE_CLEANUP_DELAY_MS ?? '0'),
    cleanupMarker: env.S4_ACP_FIXTURE_CLEANUP_MARKER ?? '',
    lateMs: Number(flag('late-ms') ?? env.S4_ACP_FIXTURE_LATE_MS ?? '0'),
    closeStdin: (flag('close-stdin') ?? env.S4_ACP_FIXTURE_CLOSE_STDIN) === '1',
    closeAfter: flag('close-stdin-after') ?? env.S4_ACP_FIXTURE_CLOSE_STDIN_AFTER ?? '',
    imageCap: !['0', 'false', 'no'].includes(String(flags.has('no-image-cap') ? '0' : env.S4_ACP_FIXTURE_NO_IMAGE_CAP ?? '1')),
    delayMs: Number(flag('delay-ms') ?? env.S4_ACP_FIXTURE_DELAY_MS ?? '0'),
    modelResult: flag('model-result') ?? env.S4_ACP_FIXTURE_MODEL_RESULT ?? '',
    strengthModels: env.S4_ACP_FIXTURE_STRENGTH_MODELS === '1',
    cachedUsage: env.S4_ACP_FIXTURE_CACHED_USAGE === '1',
  };
}

function main() {
  const config = acpConfig();
  const log = entry => {
    if (config.log) appendFileSync(config.log, `${JSON.stringify({ ...entry, pid: process.pid })}\n`);
  };
  if (process.argv[2] === 'conversations') {
    log({ kind: 'cleanup', args: process.argv.slice(2), cwd: process.cwd() });
    const finish = () => {
      if (config.cleanupMarker) writeFileSync(config.cleanupMarker, 'done');
      process.exit(config.cleanupExit);
    };
    if (config.cleanupHang) { setInterval(() => {}, 1000); return; }
    if (config.cleanupDelayMs > 0) setTimeout(finish, config.cleanupDelayMs);
    else finish();
    return;
  }
  const send = message => {
    log({ kind: 'send', message });
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  };
  const sendChunked = message => {
    log({ kind: 'send', message, chunked: true });
    const text = `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`;
    const cut = Math.floor(text.length / 2);
    process.stdout.write(text.slice(0, cut));
    setTimeout(() => process.stdout.write(text.slice(cut)), 5);
  };
  const sendBatch = messages => {
    for (const message of messages) log({ kind: 'send', message, batched: true });
    process.stdout.write(messages.map(message => `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`).join(''));
  };
  const error = (id, code, message) => send({ id, error: { code, message } });
  const update = (sessionId, value) => ({ method: 'session/update', params: { sessionId, update: value } });

  const models = config.strengthModels
    ? [
        { modelId: 'acp-fixture-model-low', name: 'ACP Fixture Low' },
        { modelId: 'acp-fixture-model-high', name: 'ACP Fixture High' },
      ]
    : [
        { modelId: 'acp-fixture-model', name: 'ACP Fixture Model' },
        { modelId: 'acp-fixture-alt', name: 'ACP Fixture Alternate' },
      ];
  const modes = [
    { id: 'default', name: 'Default' },
    { id: 'accept-edits', name: 'Accept edits' },
    { id: 'plan', name: 'Plan' },
  ];
  let currentModelId = config.strengthModels ? models[1].modelId : models[0].modelId;
  let currentModeId = modes[0].id;
  let sessionId = '';
  let created = 0;
  let activePrompt;
  let pendingPrompt;
  let permissionSeq = 0;
  let activePermission;
  let cancelled = 0;

  const sessionMeta = id => ({
    sessionId: id,
    ...(config.models ? { models: { currentModelId, availableModels: models } } : {}),
    modes: { currentModeId, availableModes: modes },
    configOptions: [
      ...(config.strengthModels ? [{ id: 'model', name: 'Model', type: 'select',
        currentValue: currentModelId.replace(/-(?:low|high)$/, '') }] : []),
      { id: 'mode', name: 'Mode', type: 'select', currentValue: currentModeId, options: modes },
    ],
  });

  function finishPrompt(result) {
    const id = activePrompt?.id ?? pendingPrompt;
    activePrompt = undefined;
    pendingPrompt = undefined;
    activePermission = undefined;
    if (id !== undefined) send({ id, result });
  }

  function promptScenario(params) {
    const blocks = Array.isArray(params.prompt) ? params.prompt : [];
    const text = blocks.filter(block => block && block.type === 'text' && typeof block.text === 'string')
      .map(block => block.text).join('');
    const trimmed = text.trim();
    if (trimmed.startsWith('permission-run ') || trimmed.startsWith('agents ')) return trimmed;
    const knownScenarios = [
      'rich', 'cancel', 'cancel-late', 'cancel-error', 'ignore-cancel', 'permission', 'permission-allow',
      'permission-child', 'permission-persistent', 'permission-persistent-deny', 'unknown-request', 'chunked',
      'batch', 'exit', 'refusal', 'max-tokens', 'prompt-error', 'silent', 'tool-hang', 'tool-silent', 'delay',
      'tool-complete', 'tool-result-first', 'tool-replace', 'assistant-image', 'model-config',
    ];
    if (knownScenarios.includes(trimmed)) return trimmed;
    return config.scenario || 'normal';
  }

  function cancel() {
    cancelled++;
    log({ kind: 'cancel', sessionId });
    if (activePrompt?.scenario === 'ignore-cancel' || deaf) return;
    if (activePrompt?.scenario.startsWith('agents ')) {
      for (const [step, ...args] of afterCancel.splice(0)) agentSteps[step](...args);
      for (const [id, name] of open) {
        send(update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: id, name: 'run_command', status: 'failed', title: name }));
      }
    }
    if (activePrompt?.scenario === 'cancel-late') {
      setTimeout(() => {
        send(update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late tail' } }));
        finishPrompt({ stopReason: 'cancelled' });
      }, 90);
      return;
    }
    if (activePrompt?.scenario === 'cancel-error') {
      error(activePrompt.id, -32000, 'fixture prompt cancelled');
      activePrompt = undefined;
      return;
    }
    if (activePrompt) finishPrompt({ stopReason: 'cancelled' });
  }

  const brain = (...at) => join(homedir(), '.gemini', 'antigravity-cli', 'brain', at[0], '.system_generated', ...at.slice(1));
  const put = (path, text) => {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, text);
  };
  const open = new Map();
  const afterCancel = [];
  let deaf = false;
  let letters = 0;
  let answered;

  function letter(to, sender, content, tool, age = 0) {
    const id = `${process.pid}-${String(1000 - ++letters)}`;
    put(brain(to, 'messages', `${id}.json`), JSON.stringify({ id, recipient: to, sender, timestamp: new Date(Date.now() - age).toISOString(), content,
      ...(tool && { sourceMetadata: { tool: { conversationId: sender, stepIndex: 2, toolCall: tool } } }) }));
  }

  function spawned(parent, call, role, child, prompt) {
    put(brain(parent, 'subagents', `${child}.json`), JSON.stringify({ conversationId: child, subagentDescriptor: { typeName: 'self', role }, state: 'SUBAGENT_STATE_ALIVE' }));
    letter(child, `${child}/task-9`, 'Task finished');
    letter(child, parent, prompt, { id: call, name: 'invoke_subagent', argumentsJson: JSON.stringify({ Prompt: prompt, Role: role, TypeName: 'self' }) });
    put(brain(child, 'logs', 'transcript.jsonl'), `${JSON.stringify({ step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: new Date().toISOString(),
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-30T14:19:10Z sender=${parent} priority=MESSAGE_PRIORITY_HIGH content=${prompt}\n</SYSTEM_MESSAGE>` })}\n`);
  }

  const agentSteps = {
    spawn(call, role, child, prompt = 'Do it.') {
      agentSteps.dispatch(call, role, 'in_progress', prompt);
      if (child) spawned(sessionId, call, role, child, prompt);
      agentSteps.dispatched(call);
    },
    dispatch: (call, role, status = 'in_progress', prompt = 'Do it.') => send(update(sessionId, { sessionUpdate: 'tool_call', toolCallId: call, name: 'invoke_subagent', kind: 'other',
      title: 'Run invoke_subagent', status, rawInput: { Prompt: prompt, Role: role, TypeName: 'self' } })),
    dispatched: (call, status = 'completed') => send(update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: call, name: 'invoke_subagent', kind: 'other', title: 'Run invoke_subagent', status })),
    files: (call, role, child) => spawned(sessionId, call, role, child, 'Do it.'),
    below: (parent, child) => spawned(parent, `call_${child}`, 'Worker', child, 'Do its part.'),
    run(child, call, command) {
      const id = `${child}:${call}`, tool = { toolCallId: id, name: 'run_command', kind: 'execute', title: command, rawInput: { CommandLine: command } };
      open.set(id, command);
      send(update(sessionId, { sessionUpdate: 'tool_call', ...tool, status: 'pending' }));
      send(update(sessionId, { sessionUpdate: 'tool_call_update', ...tool, status: 'in_progress' }));
    },
    ran(child, call, status = 'completed') {
      const id = `${child}:${call}`;
      send(update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: id, name: 'run_command', kind: 'execute', title: open.get(id), status, rawOutput: { output: 'done', exit_code: 0 } }));
      open.delete(id);
    },
    async ask(child, call, command) {
      const tool = { toolCallId: `${child}:${call}`, name: 'run_command', kind: 'execute', title: command, rawInput: { CommandLine: command } };
      send(update(sessionId, { sessionUpdate: 'tool_call', ...tool, status: 'pending' }));
      const { promise, resolve } = Promise.withResolvers();
      answered = resolve;
      send({ id: `ask-${++permissionSeq}`, method: 'session/request_permission', params: { sessionId, toolCall: { ...tool, status: 'pending' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } });
      const allowed = (await promise)?.outcome?.optionId === 'allow';
      send(update(sessionId, { sessionUpdate: 'tool_call_update', ...tool, status: allowed ? 'completed' : 'failed' }));
      if (!allowed) letter(sessionId, 'system', `Subagent "${child}" has been explicitly canceled by the user and will be idle until you send a message to it directly.`);
    },
    letter: (child, content, age) => letter(sessionId, child, content, undefined, age),
    tell: (child, message) => send(update(sessionId, { sessionUpdate: 'tool_call', toolCallId: `tell-${++permissionSeq}`, name: 'send_message', kind: 'other', title: 'Run send_message', status: 'completed', rawInput: { Message: message, Recipient: child } })),
    say: text => send(update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })),
    wait: ms => pause(ms),
    hold: () => new Promise(() => {}),
    deaf() { deaf = true; },
    late(...steps) { afterCancel.push(...steps); },
    die: () => process.exit(3),
  };

  async function play(prompt) {
    for (const id of open.keys()) agentSteps.ran(...id.split(':'), 'failed');
    let stopReason = 'end_turn';
    for (const [step, ...args] of JSON.parse(prompt.scenario.slice(7))) {
      if (step === 'stopReason') {
        stopReason = args[0];
        continue;
      }
      await agentSteps[step](...args);
      if (activePrompt !== prompt) return;
    }
    finishPrompt({ stopReason });
  }

  function runPrompt(id, params) {
    if (!sessionId || params.sessionId !== sessionId) {
      error(id, -32004, 'session not found');
      return;
    }
    const scenario = promptScenario(params);
    activePrompt = { id, scenario, params };
    if (scenario.startsWith('agents ')) { void play(activePrompt); return; }
    if (scenario === 'exit') {
      log({ kind: 'exit', scenario });
      setTimeout(() => process.exit(3), 5);
      return;
    }
    if (scenario === 'prompt-error') {
      send({ id, error: { code: -32000, message: 'fixture prompt failed' } });
      activePrompt = undefined;
      return;
    }
    if (scenario === 'refusal') {
      finishPrompt({ stopReason: 'refusal' });
      return;
    }
    if (scenario === 'max-tokens') {
      send(update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thought too long' } }));
      finishPrompt({ stopReason: 'max_tokens' });
      return;
    }
    if (scenario === 'cancel' || scenario === 'cancel-late' || scenario === 'cancel-error') {
      send(update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'waiting for cancel' } }));
      return;
    }
    if (scenario === 'silent') {
      log({ kind: 'silent', sessionId });
      return;
    }
    if (scenario === 'tool-hang') {
      send(update(sessionId, {
        sessionUpdate: 'tool_call', toolCallId: 'tool-hang', title: 'Stuck tool', kind: 'execute', status: 'in_progress', rawInput: { command: 'sleep' },
      }));
      return;
    }
    if (scenario === 'ignore-cancel') {
      send(update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'waiting forever' } }));
      return;
    }
    if (scenario === 'tool-silent') {
      send(update(sessionId, {
        sessionUpdate: 'tool_call', toolCallId: 'tool-silent', title: 'Silent after tool', kind: 'execute', status: 'in_progress', rawInput: {},
      }));
      send(update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'tool-silent', status: 'completed' }));
      return;
    }
    if (scenario === 'tool-complete') {
      send(update(sessionId, {
        sessionUpdate: 'tool_call', toolCallId: 'tool-done', title: 'Done first', status: 'completed', rawInput: { x: 1 },
        content: [{ type: 'content', content: { type: 'text', text: 'complete' } }],
      }));
      send(update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'tool complete' } }));
      finishPrompt({ stopReason: 'end_turn' });
      return;
    }
    if (scenario === 'tool-result-first') {
      send(update(sessionId, {
        sessionUpdate: 'tool_call_update', toolCallId: 'tool-r', title: 'Result first', kind: 'execute', status: 'in_progress',
        content: [{ type: 'content', content: { type: 'text', text: 'partial result' } }],
      }));
      send(update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'tool-r', status: 'completed' }));
      send(update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'tool result done' } }));
      finishPrompt({ stopReason: 'end_turn' });
      return;
    }
    if (scenario === 'tool-replace') {
      send(update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'before tool' } }));
      send(update(sessionId, {
        sessionUpdate: 'tool_call_update', toolCallId: 'tool-x', title: 'Replace', status: 'in_progress',
        content: [{ type: 'content', content: { type: 'image', data: 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', mimeType: 'image/gif' } }],
      }));
      send(update(sessionId, {
        sessionUpdate: 'tool_call_update', toolCallId: 'tool-x', status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'replaced result' } }],
      }));
      send(update(sessionId, {
        sessionUpdate: 'tool_call_update', toolCallId: 'tool-keep', title: 'Keep', status: 'in_progress',
        content: [{ type: 'content', content: { type: 'text', text: 'kept result' } }],
      }));
      send(update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'tool-keep', status: 'completed' }));
      finishPrompt({ stopReason: 'end_turn' });
      return;
    }
    if (scenario === 'assistant-image') {
      send(update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'see image ' } }));
      send(update(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'image', data: 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', mimeType: 'image/gif' },
      }));
      send(update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'after' } }));
      finishPrompt({ stopReason: 'end_turn' });
      return;
    }
    if (scenario === 'permission' || scenario === 'permission-allow' || scenario === 'permission-child' || scenario.startsWith('permission-persistent') || scenario.startsWith('permission-run ')) {
      activePermission = `perm-${++permissionSeq}`;
      pendingPrompt = id;
      activePrompt = { id, scenario };
      const rawInput = scenario.startsWith('permission-run ') ? { CommandLine: scenario.slice(15) } : scenario === 'permission-allow' || scenario === 'permission-child' || scenario === 'permission-persistent'
        ? { CommandLine: 'pf step note' } : scenario === 'permission-persistent-deny' ? { CommandLine: 'git push' } : undefined;
      send({
        id: activePermission,
        method: 'session/request_permission',
        params: {
          sessionId: scenario === 'permission-child' ? `${sessionId}-child` : sessionId,
          toolCall: { toolCallId: `tool-${permissionSeq}`, title: 'Run fixture command', kind: 'execute', status: 'pending',
            ...(rawInput ? { rawInput } : {}) },
          options: scenario.startsWith('permission-persistent')
            ? [
                { optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' },
                { optionId: 'reject_always', name: 'Reject always', kind: 'reject_always' },
              ]
            : [
                { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
                { optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' },
                { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
              ],
        },
      });
      return;
    }
    if (scenario === 'unknown-request') {
      pendingPrompt = id;
      activePrompt = { id, scenario };
      send({ id: `unknown-${id}`, method: 'fixture/unknown', params: { sessionId, detail: 'probe' } });
      return;
    }
    if (scenario === 'chunked') {
      sendChunked(update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'chunk one' } }));
      setTimeout(() => {
        sendChunked({ id, result: { stopReason: 'end_turn' } });
        activePrompt = undefined;
      }, 20);
      return;
    }
    if (scenario === 'batch') {
      sendBatch([
        update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'batch one' } }),
        update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'batch thought' } }),
        { id, result: { stopReason: 'end_turn' } },
      ]);
      activePrompt = undefined;
      return;
    }
    if (scenario === 'model-config') {
      send(update(sessionId, { sessionUpdate: 'config_option_update',
        configOptions: [{ id: 'model', currentValue: currentModelId.replace(/-(?:low|high)$/, '') }, { id: 'mode', currentValue: currentModeId }] }));
      send(update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'model config' } }));
      finishPrompt({ stopReason: 'end_turn' });
      return;
    }
    if (scenario === 'rich') {
      sendChunked(update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'rich text' } }));
      setTimeout(() => {
        send(update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'rich thought' } }));
        send(update(sessionId, {
          sessionUpdate: 'tool_call', toolCallId: 'tool-rich', title: 'Read fixture', kind: 'read', status: 'pending',
          content: [{ type: 'content', content: { type: 'text', text: 'before' } }],
        }));
        send(update(sessionId, {
          sessionUpdate: 'tool_call_update', toolCallId: 'tool-rich', status: 'completed',
          content: [
            { type: 'content', content: { type: 'text', text: 'after' } },
            { type: 'content', content: { type: 'image', data: 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', mimeType: 'image/gif' } },
          ],
        }));
        send(update(sessionId, { sessionUpdate: 'usage_update', used: 42, size: 1048576 }));
        send(update(sessionId, { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'review', description: 'Review' }] }));
        send(update(sessionId, { sessionUpdate: 'current_mode_update', currentModeId }));
        send(update(sessionId, { sessionUpdate: 'config_option_update', configOptions: [{ id: 'mode', currentValue: currentModeId }] }));
        send(update(sessionId, { sessionUpdate: 'session_info_update', title: 'Fixture session' }));
        send({ id, result: { stopReason: 'end_turn', _meta: { usage: config.cachedUsage
          ? { inputTokens: 12, outputTokens: 4, cachedReadTokens: 10191, cachedWriteTokens: 2 }
          : { inputTokens: 12, outputTokens: 4 } } } });
        activePrompt = undefined;
      }, 20);
      return;
    }
    const reply = () => {
      send(update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fixture reply' } }));
      finishPrompt({ stopReason: 'end_turn' });
    };
    if (config.delayMs > 0) setTimeout(reply, config.delayMs);
    else reply();
  }

  function receive(message) {
    log({ kind: 'recv', message });
    const { id, method, params } = message;
    if (message.error || (message.result !== undefined && !method)) {
      if (String(id).startsWith('ask-')) { answered(message.result); return; }
      if (activePermission && String(id) === activePermission) {
        const outcome = message.error ? 'client-error'
          : message.result?.outcome?.outcome === 'selected' ? String(message.result.outcome.optionId) : 'cancelled';
        activePermission = undefined;
        send(update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'tool-perm', title: 'Permission', status: 'completed' }));
        send(update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'tool-perm', status: 'completed', rawOutput: outcome }));
        send(update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `permission ${outcome}` } }));
        finishPrompt({ stopReason: outcome === 'cancelled' ? 'cancelled' : 'end_turn' });
        return;
      }
      if (pendingPrompt !== undefined && activePrompt?.scenario === 'unknown-request' && String(id) === `unknown-${pendingPrompt}`) {
        const outcome = message.error ? `error ${message.error.code}` : 'accepted';
        send(update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `unknown ${outcome}` } }));
        finishPrompt({ stopReason: 'end_turn' });
        return;
      }
      return;
    }
    if (method === 'initialize') {
      if (config.initError) { error(id, -32000, 'fixture initialize refused'); return; }
      send({
        id,
        result: {
          protocolVersion: config.protocol,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: config.imageCap, audio: false, embeddedContext: false },
            sessionCapabilities: { resume: config.resumeCap, close: true, load: true, list: false, fork: true },
          },
          agentInfo: { name: 'acp-fixture', version: '1.0.0' },
          authMethods: [],
        },
      });
      if (config.closeStdin) {
        setTimeout(() => { try { closeSync(0); } catch {} setInterval(() => {}, 1000); }, 5);
      }
      return;
    }
    if (method === 'session/new') {
      if (typeof params?.cwd !== 'string' || !Array.isArray(params?.mcpServers)) { error(id, -32602, 'invalid session/new params'); return; }
      sessionId = `acp-fixture-${process.pid}-${++created}`;
      send({ id, result: sessionMeta(sessionId) });
      if (config.closeAfter === 'session/new' || config.closeAfter === 'initialize') {
        setTimeout(() => { try { closeSync(0); } catch {} setInterval(() => {}, 1000); }, 5);
      }
      return;
    }
    if (method === 'session/resume') {
      if (!params || typeof params.sessionId !== 'string' || !params.sessionId) { error(id, -32602, 'missing session id'); return; }
      if (config.resume === 'reject') { error(id, -32002, 'fixture resume refused'); return; }
      if (config.resume === 'unknown') { error(id, -32001, 'fixture session not found'); return; }
      sessionId = params.sessionId;
      send({ id, result: sessionMeta(sessionId) });
      return;
    }
    if (method === 'session/load') {
      error(id, -32601, 'session/load is not available');
      return;
    }
    if (method === 'session/prompt') { runPrompt(id, params ?? {}); return; }
    if (method === 'session/cancel') { cancel(); return; }
    if (method === 'session/set_model') {
      const next = typeof params?.modelId === 'string' ? models.find(model => model.modelId === params.modelId) : undefined;
      if (!next) { error(id, -32602, 'unknown model'); return; }
      currentModelId = next.modelId;
      if (config.modelResult === 'empty') send({ id, result: {} });
      else if (config.modelResult === 'conflict') send({ id, result: { modelId: 'acp-fixture-other' } });
      else if (config.modelResult === 'invalid') send({ id, result: { modelId: 7 } });
      else send({ id, result: { modelId: currentModelId } });
      return;
    }
    if (method === 'session/set_mode') {
      const next = typeof params?.modeId === 'string' ? modes.find(mode => mode.id === params.modeId) : undefined;
      if (!next) { error(id, -32602, 'unknown mode'); return; }
      currentModeId = next.id;
      send({ id, result: { modeId: currentModeId } });
      return;
    }
    if (method === 'session/set_config_option') {
      send({ id, result: { configOptions: sessionMeta(sessionId).configOptions } });
      return;
    }
    if (id !== undefined) { error(id, -32601, `Method not found: ${method}`); return; }
  }

  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    buffer += chunk;
    for (let end; (end = buffer.indexOf('\n')) !== -1; buffer = buffer.slice(end + 1)) {
      const line = buffer.slice(0, end).trim();
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message && typeof message === 'object') receive(message);
    }
  });
  process.stdin.on('end', () => {
    if (config.lateMs > 0) {
      setTimeout(() => {
        if (sessionId) send(update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late frame' } }));
        else send({ method: 'fixture/late', params: {} });
        process.exit(0);
      }, config.lateMs);
      return;
    }
    process.exit(0);
  });
  process.stdin.on('error', () => process.exit(0));
  log({
    kind: 'launch', args: process.argv.slice(2), cwd: process.cwd(), cancelled,
    envKeys: Object.keys(process.env).sort(),
    PF_STEP: process.env.PF_STEP ?? null,
    session: process.env.PF_STATION_SESSION ?? null,
    ACP_POLICY_MARKER: process.env.ACP_POLICY_MARKER ?? null,
    agyForce: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE ?? null,
    agyUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
