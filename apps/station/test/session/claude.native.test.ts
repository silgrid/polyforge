// carries: packages/session/src/adapters/*.ts packages/session/src/pi-extensions/* packages/session/src/store.ts
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { allowAll, presets, SHELL_RULE, claudeRewindPoint, forkClaudeSession, listClaudeForkEntries, readTypes, typesSnapshot, type Access, type Runtime } from '@polyforge/session/host';
import { later } from '../../../../test/fixtures/teardown.ts';
import { claude } from './adapters.ts';
import { agentPromptEverywhere, type Sent } from './agent-prompt.ts';
import { fakeClaudeApi, toolsOf, type Block, type Wire } from './fake-claude-api.ts';

async function until<T>(find: () => T | undefined): Promise<T> {
  const deadline = Date.now() + 60_000;
  while (true) {
    const result = find();
    if (result !== undefined) return result;
    if (Date.now() >= deadline) throw new Error('Timed out waiting for a Claude event');
    await delay(20);
  }
}

function text(message: Wire): string {
  const content = message.content;
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content as Wire[] : [];
  return blocks.filter(block => block.type === 'text' && typeof block.text === 'string' && !block.text.startsWith('<system-reminder>'))
    .map(block => block.text).join('');
}

async function claudeHome(t: TestContext, url: string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'station-claude-')));
  later(t, () => rm(root, { recursive: true, force: true }));
  const id = randomUUID();
  const cwd = join(root, 'worktree'), home = join(root, 'home'), stateDir = join(root, 'station', id, 'runtime');
  const saved = { ...process.env };
  later(t, () => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });
  for (const key of Object.keys(saved)) if (/^(?:ANTHROPIC_|CLAUDE_|CLAUDECODE$)/.test(key)) delete process.env[key];
  Object.assign(process.env, {
    HOME: home, XDG_CACHE_HOME: join(root, 'cache'), XDG_CONFIG_HOME: join(root, 'config'),
    ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'sk-ant-fixture-not-a-key',
    DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1', DISABLE_ERROR_REPORTING: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    ...(process.getuid?.() === 0 ? { IS_SANDBOX: '1' } : {}),
  });
  await mkdir(cwd);
  await mkdir(stateDir, { recursive: true });
  return { root, id, cwd, home, stateDir };
}

test('Claude CLI: a truncating resume continues the same native session from before an earlier prompt', {
  skip: process.env.PF_STATION_CLAUDE_TEST_REAL !== '1', timeout: 180_000,
}, async t => {
  const contexts: string[][] = [];
  let countTokens = 0;
  const { id, cwd, home, stateDir } = await claudeHome(t, await fakeClaudeApi(t, body => {
    const context = body.messages.filter(message => message.role === 'user' || message.role === 'assistant')
      .map(message => `${message.role}:${text(message)}`).filter(line => !line.endsWith(':'));
    contexts.push(context);
    return [{ text: `答${context.at(-1)?.slice('user:'.length)}` }];
  }, url => { if (url.startsWith('/v1/messages/count_tokens')) countTokens++; }));
  let runtime: Runtime | undefined;
  later(t, () => runtime?.close());

  const events: Wire[] = [];
  const exits: (Error | undefined)[] = [];
  let exited = Promise.withResolvers<void>();
  const start = (resumeAt?: string) => {
    exited = Promise.withResolvers<void>();
    return claude.start({ id, cwd, stateDir, access: undefined, ...(resumeAt ? { resumeAt } : {}), onEvent: event => events.push(event),
      onExit: error => { exits.push(error); exited.resolve(); } });
  };
  const ask = async (prompt: string) => {
    const from = events.length;
    const requests = contexts.length;
    await runtime!.prompt(prompt);
    assert.deepEqual(await until(() => events.slice(from).find(event => event.type === 'agent_settled')),
      { type: 'agent_settled', aborted: false });
    assert.equal(events.slice(from).some(event => event.type === 'prompt_error'), false);
    assert.equal(contexts.length, requests + 1, 'one model request per prompt');
    t.diagnostic(`${prompt} → ${JSON.stringify(contexts.at(-1))}`);
    return contexts.at(-1);
  };
  const stop = async () => {
    runtime!.close();
    await exited.promise;
    runtime = undefined;
    assert.deepEqual(exits.at(-1), undefined);
  };
  const source = { id, cwd, stateDir };
  const prompts = async () => (await listClaudeForkEntries(source)).map(entry => entry.content);
  const transcripts = async () => (await readdir(join(home, '.claude', 'projects'), { recursive: true }))
    .filter(name => name.endsWith('.jsonl'));

  assert.equal(await claude.available(), true);
  runtime = await start();
  await ask('一');
  const breakdown = await until(() => events.find(event => event.type === 'context_usage' && Array.isArray((event.stats as Wire)?.categories)));
  t.diagnostic(`usage: ${JSON.stringify(breakdown)}`);
  assert.ok(((breakdown.stats as Wire).categories as Wire[]).some(row => row.kind === 'used'));
  assert.equal(countTokens, 0);
  await ask('二');
  assert.deepEqual(await ask('三'), ['user:一', 'assistant:答一', 'user:二', 'assistant:答二', 'user:三']);
  await stop();
  const files = await transcripts();
  assert.equal(files.length, 1);
  assert.match(files[0]!, new RegExp(`/${id}\\.jsonl$`));
  t.diagnostic(`transcript: ${files[0]}`);

  const entries = await listClaudeForkEntries(source);
  assert.deepEqual(entries.map(entry => entry.content), [[{ type: 'text', text: '一' }], [{ type: 'text', text: '二' }], [{ type: 'text', text: '三' }]]);
  const resumeAt = await claudeRewindPoint(source, entries[1]!.entryId);

  runtime = await start(resumeAt);
  assert.deepEqual(await ask('二改'), ['user:一', 'assistant:答一', 'user:二改']);
  await stop();
  assert.deepEqual(await prompts(), [[{ type: 'text', text: '一' }], [{ type: 'text', text: '二改' }]]);

  runtime = await start();
  assert.deepEqual(await ask('四'), ['user:一', 'assistant:答一', 'user:二改', 'assistant:答二改', 'user:四']);
  await stop();
  assert.deepEqual(await prompts(), [[{ type: 'text', text: '一' }], [{ type: 'text', text: '二改' }], [{ type: 'text', text: '四' }]]);
  assert.deepEqual(await transcripts(), files);
  assert.deepEqual(exits, [undefined, undefined, undefined]);
  const transcript = await readFile(join(home, '.claude', 'projects', files[0]!), 'utf8');
  const rows = transcript.trimEnd().split('\n').map(line => JSON.parse(line) as Wire);
  const user = (prompt: string) => rows.filter(row => row.type === 'user' && text(row.message as Wire) === prompt);
  assert.deepEqual(user('二改').map(row => row.parentUuid), [resumeAt]);
  assert.deepEqual(user('二').map(row => row.parentUuid), [resumeAt]);
  assert.equal(user('三').length, 1);
  const evidence = process.env.PF_STATION_CLAUDE_TEST_RECORD;
  if (evidence) await writeFile(evidence, transcript);
});

type Request = { tools: string[]; prompt: string; results: Wire[] };

async function pointSession(t: TestContext, access: Access, calls: Record<string, (root: string) => Block>) {
  const requests: Request[] = [];
  const { root, id, cwd, stateDir } = await claudeHome(t, await fakeClaudeApi(t, ({ messages, ...body }) => {
    const last = messages.at(-1)!;
    const results = Array.isArray(last.content) ? (last.content as Wire[]).filter(block => block.type === 'tool_result') : [];
    const prompt = [...messages].reverse().map(message => message.role === 'user' ? text(message) : '').find(Boolean) ?? '';
    const tools = toolsOf(body);
    requests.push({ tools, prompt, results });
    return [tools.length && !results.length && calls[prompt] ? calls[prompt](root) : { text: '好' }];
  }));
  const events: Wire[] = [];
  let exited = Promise.withResolvers<Error | undefined>();
  let runtime: Runtime | undefined;
  later(t, async () => {
    runtime?.close();
    if (runtime) await exited.promise;
  });
  const start = async () => {
    exited = Promise.withResolvers<Error | undefined>();
    return runtime = await claude.start({ id, cwd, stateDir, access, onEvent: event => events.push(event), onExit: exited.resolve });
  };
  await start();
  const settled = (from: number) => until(() => events.slice(from).find(event => event.type === 'agent_settled'));
  const reopen = async () => {
    runtime!.close();
    assert.equal(await exited.promise, undefined);
    return start();
  };
  return { root, cwd, runtime: runtime!, events, requests, settled, reopen };
}

const realClaude = { skip: process.env.PF_STATION_CLAUDE_TEST_REAL !== '1', timeout: 180_000 };

test('Claude CLI: 防误操作 under bypassPermissions puts git push to the host dialog and refuses a Write outside the working directory', realClaude, async t => {
  const s = await pointSession(t, presets.guard, {
    push: () => ({ tool: 'Bash', input: { command: 'git push origin main', description: 'push' } }),
    'cd and push': () => ({ tool: 'Bash', input: { command: 'cd . && git push origin main' } }),
    write: root => ({ tool: 'Write', input: { file_path: join(root, 'outside.txt'), content: 'OUTSIDE' } }),
  });
  assert.equal(s.runtime.access!(), presets.guard);
  for (const [prompt, command] of [['push', 'git push origin main'], ['cd and push', 'cd . && git push origin main']] as const) {
    const from = s.events.length;
    await s.runtime.prompt(prompt);
    const dialog = await until(() => s.events.slice(from).find(event => event.type === 'extension_ui_request'));
    t.diagnostic(`${prompt} dialog: ${JSON.stringify(dialog)}`);
    assert.equal(dialog.message, command);
    assert.equal(dialog.always, undefined);
    await s.runtime.answer!(String(dialog.id), { confirmed: false });
    await s.settled(from);
    assert.equal(s.requests.find(row => row.prompt === prompt && row.results.length)?.results[0]?.is_error, true);
  }

  const from = s.events.length;
  await s.runtime.prompt('write');
  const settledOrAsked = await until(() => s.events.slice(from).find(event => event.type === 'agent_settled' || event.type === 'extension_ui_request'));
  if (settledOrAsked.type === 'extension_ui_request') {
    t.diagnostic(`write dialog: ${JSON.stringify(settledOrAsked)}`);
    assert.fail('a Write outside the working directory was put to the user instead of refused');
  }
  const result = s.requests.find(row => row.prompt === 'write' && row.results.length)?.results[0];
  t.diagnostic(`write result: ${JSON.stringify(result)}`);
  assert.equal(result?.is_error, true);
  assert.equal(existsSync(join(s.root, 'outside.txt')), false);
});

test('Claude CLI: a read-only point starts without Edit and Write (the init frame and the model request list neither)', realClaude, async t => {
  const s = await pointSession(t, { ...allowAll, files: 'read-only' }, {});
  assert.deepEqual(s.runtime.access!(), { ...allowAll, files: 'read-only' });
  const from = s.events.length;
  await s.runtime.prompt('hello');
  await s.settled(from);
  assert.equal(s.events.some(event => event.type === 'prompt_error'), false);
  const tools = s.requests.find(row => row.prompt === 'hello' && row.tools.length)?.tools ?? [];
  t.diagnostic(`tools: ${tools.join(',')}`);
  assert.ok(tools.includes('Read'));
  for (const name of ['Edit', 'Write', 'NotebookEdit']) assert.equal(tools.includes(name), false, name);
});

test('Claude CLI: a timer is reported as its turn ends, comes back with the session and goes when it is deleted', realClaude, async t => {
  let id = '';
  const s = await pointSession(t, allowAll, {
    make: () => ({ tool: 'CronCreate', input: { cron: '0 9 * * 1', prompt: '看发布结果', recurring: true } }),
    drop: () => ({ tool: 'CronDelete', input: { id } }),
  });
  const timers = (from: number) => s.events.slice(from).filter(event => event.type === 'background_task');
  await s.runtime.prompt('make');
  await s.settled(0);
  const [made, ...others] = timers(0);
  t.diagnostic(`made: ${JSON.stringify(made)}`);
  assert.deepEqual(others, []);
  assert.deepEqual([made?.kind, made?.label, made?.status], ['cron', '看发布结果', 'running']);
  assert.ok(Number(made!.nextAt) > Date.now());
  id = String(made!.taskId);

  let from = s.events.length;
  const runtime = await s.reopen();
  assert.deepEqual(timers(from), [made]);

  from = s.events.length;
  await runtime.prompt('drop');
  await s.settled(from);
  assert.deepEqual(timers(from), [{ ...made, status: 'completed' }]);
});

async function askingAgent(t: TestContext, background: boolean) {
  const asks = Promise.withResolvers<void>(), mainEnds = Promise.withResolvers<void>();
  const results: Wire[] = [], systems: string[] = [];
  const { cwd, id, stateDir } = await claudeHome(t, await fakeClaudeApi(t, async body => {
    if (!toolsOf(body).length) return [{ text: '好' }];
    const all = JSON.stringify(body.messages);
    const last = body.messages.findLast(message => message.role === 'user')!;
    const got = Array.isArray(last.content) ? (last.content as Wire[]).filter(block => block.type === 'tool_result') : [];
    if (all.includes('SUBWORK') && !all.includes('MAINWORK')) {
      systems.push((body.system as Wire[]).map(block => block.text).join('\n'));
      results.push(...got);
      if (got.length) return [{ text: '子代理做完了' }];
      await asks.promise;
      return [{ tool: 'Bash', input: { command: 'echo done > ran.txt', description: 'write the file' } }];
    }
    if (got.length) {
      await mainEnds.promise;
      return [{ text: '派出去了' }];
    }
    if (all.includes('task-notification') || all.includes('SECOND')) return [{ text: '知道了' }];
    return [{ tool: 'Agent', input: { description: '写文件', prompt: 'SUBWORK', subagent_type: 'general-purpose', run_in_background: background } }];
  }));
  const events: Wire[] = [];
  const exited = Promise.withResolvers<Error | undefined>();
  const runtime = await claude.start({ id, cwd, stateDir, access: presets.ask, onEvent: event => events.push(event), onExit: exited.resolve });
  later(t, async () => {
    asks.resolve();
    mainEnds.resolve();
    runtime.close();
    await exited.promise;
  });
  await runtime.prompt('MAINWORK');
  const event = (type: string, from = 0) => until(() => events.slice(from).find(item => item.type === type));
  return { runtime, events, event, results, systems, asks: asks.resolve, mainEnds: mainEnds.resolve,
    closed: (box: Wire) => events.some(item => item.type === 'extension_ui_closed' && item.id === box.id),
    async allow(box: Wire) {
      assert.equal(box.agent, '写文件');
      await runtime.answer!(String(box.id), { confirmed: true });
      const result = await until(() => results[0]);
      t.diagnostic(`sub-agent's result: ${JSON.stringify(result)}`);
      assert.notEqual(result.is_error, true);
      assert.equal(await readFile(join(cwd, 'ran.txt'), 'utf8'), 'done\n');
    } };
}

test('Claude CLI: a sub-agent\'s box outlives the main turn and a later one; once allowed, its command runs', realClaude, async t => {
  const s = await askingAgent(t, true);
  s.asks();
  const box = await s.event('extension_ui_request');
  s.mainEnds();
  await s.event('agent_settled');
  const from = s.events.length;
  await s.runtime.prompt('SECOND');
  await s.event('agent_settled', from);
  assert.equal(s.closed(box), false);
  await s.allow(box);
  assert.ok(s.systems[0]!.includes(SHELL_RULE), 'the sub-agent has the shell rule');
});

test('Claude CLI: a sub-agent that asks while the main session is idle gets a box; once allowed, its command runs', realClaude, async t => {
  const s = await askingAgent(t, true);
  s.mainEnds();
  await s.event('agent_settled');
  s.asks();
  await s.allow(await s.event('extension_ui_request'));
});

test('Claude CLI: a stop leaves a background sub-agent\'s box until that sub-agent is stopped', realClaude, async t => {
  const s = await askingAgent(t, true);
  s.asks();
  const box = await s.event('extension_ui_request');
  await s.runtime.abort();
  assert.equal((await s.event('agent_settled')).aborted, true);
  await delay(1_000);
  assert.equal(s.closed(box), false);
  await s.runtime.stopTask!(String((await s.event('background_task')).taskId));
  await until(() => s.closed(box) || undefined);
  assert.deepEqual(s.results, []);
});

test('Claude CLI: a stop closes the box of a foreground sub-agent', realClaude, async t => {
  const s = await askingAgent(t, false);
  s.asks();
  const box = await s.event('extension_ui_request');
  await s.runtime.abort();
  assert.equal((await s.event('agent_settled')).aborted, true);
  await until(() => s.closed(box) || undefined);
});

test('Claude CLI: the built-in subagent types it reports are the ones the settings page lists', realClaude, async t => {
  const { cwd, home } = await claudeHome(t, 'http://127.0.0.1:9');
  const child = spawn('claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence'],
    { cwd, stdio: ['pipe', 'pipe', 'ignore'] });
  later(t, () => child.kill('SIGKILL'));
  child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: 'types', request: { subtype: 'initialize' } })}\n`);
  let names: string[] = [];
  for await (const line of createInterface({ input: child.stdout })) {
    const message = JSON.parse(line);
    if (message.type !== 'control_response') continue;
    names = message.response.response.agents.map((agent: { name: string }) => agent.name);
    break;
  }
  const listed = typesSnapshot(readTypes(home), null, () => ({ kind: 'native' })).builtins.claude;
  assert.deepEqual(names.sort(), listed.map(item => item.name).sort());
});

test('Claude CLI: a rewind and a fork after parallel calls and a failing hook send every call with its result', realClaude, async t => {
  const requests: Wire[][] = [];
  const { id, cwd, home, stateDir } = await claudeHome(t, await fakeClaudeApi(t, body => {
    requests.push(body.messages);
    const last = body.messages.findLast(message => message.role === 'user')!;
    if (toolsOf(body).length && text(last) === 'work') return ['one', 'two', 'three'].map(word => ({ tool: 'Bash', input: {
      command: `echo ${word}`, description: word } }));
    return [{ text: '好' }];
  }));
  await mkdir(join(home, '.claude'), { recursive: true });
  await writeFile(join(home, '.claude', 'settings.json'), JSON.stringify({ hooks: {
    PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'exit 1' }] }] } }));
  const say = async (session: string, prompts: string[], resumeAt?: string) => {
    const events: Wire[] = [];
    const exited = Promise.withResolvers<void>();
    const runtime = await claude.start({ id: session, cwd, stateDir, access: undefined, ...(resumeAt ? { resumeAt } : {}),
      onEvent: event => events.push(event), onExit: () => exited.resolve() });
    for (const prompt of prompts) {
      const from = events.length;
      await runtime.prompt(prompt);
      await until(() => events.slice(from).find(event => event.type === 'agent_settled'));
    }
    runtime.close();
    await exited.promise;
    return requests.findLast(messages => messages.some(message => text(message).includes(prompts.at(-1)!)))!;
  };
  const pairs = (messages: Wire[]) => {
    const blocks = messages.flatMap(message => Array.isArray(message.content) ? message.content as Wire[] : []);
    return { calls: blocks.filter(block => block.type === 'tool_use').map(block => block.id),
      results: blocks.filter(block => block.type === 'tool_result').map(block => block.tool_use_id).sort() };
  };
  const live = pairs(await say(id, ['start', 'work', 'after']));
  assert.equal(live.calls.length, 3);
  assert.deepEqual(live.results, [...live.calls].sort());
  const source = { id, cwd, stateDir };
  const { entryId } = (await listClaudeForkEntries(source)).at(-1)!;
  const child = { id: randomUUID() };
  await forkClaudeSession(source, child, entryId);
  assert.deepEqual(pairs(await say(child.id, ['forked'])), live);
  assert.deepEqual(pairs(await say(id, ['edited'], await claudeRewindPoint(source, entryId))), live);
});

test("Claude CLI: an agent's prompt reaches the model once, after the session rules, in every start, and 只看 has no tool that edits files", realClaude, async t => {
  const sent: Sent[] = [];
  const { root, cwd } = await claudeHome(t, await fakeClaudeApi(t, body => {
    sent.push({ system: (body.system as { text: string }[]).map(block => block.text).join('\n'), tools: toolsOf(body), text: JSON.stringify(body.messages) });
    return [{ text: '好' }];
  }));
  await agentPromptEverywhere(t, 'claude', { state: root, cwd, sent, writers: ['Edit', 'Write', 'NotebookEdit'] });
});
