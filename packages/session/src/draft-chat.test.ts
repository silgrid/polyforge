import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { draftChat, type DraftChatRequest } from '../index.ts';
import { claudeIsolationEnv } from '@polyforge/contract/host';
import { claudeIsolationArgs } from './runtime/spawn/index.ts';

const T = { timeout: 30_000 };

async function tempDir(t: TestContext, prefix = 'draft-chat-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function baseEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: `${dirname(process.execPath)}:${process.env.PATH ?? '/usr/bin:/bin'}`,
    HOME: '/base/home-sentinel',
    USER: 'base-user',
    LOGNAME: 'base-login',
    SHELL: '/bin/base-shell',
    TMPDIR: '/base/tmp-sentinel',
    XDG_CONFIG_HOME: '/base/xdg-config',
    XDG_DATA_HOME: '/base/xdg-data',
    XDG_STATE_HOME: '/base/xdg-state',
    XDG_CACHE_HOME: '/base/xdg-cache',
    LANG: 'C.UTF-8',
    TZ: 'zone-sentinel',
    LC_DRAFT_SENTINEL: 'lc-ok',
    POLYFORGE_CONFIG_DIR: '/state/config-secret',
    PF_STATION_PASSWORD: 'station-secret-sentinel',
    PI_WEB_PASSWORD: 'web-secret-sentinel',
    PF_STEP_TOKEN: 'step-token-sentinel',
    PF_TASK_TOKEN: 'task-token-sentinel',
    PF_DAEMON_ID: 'daemon-sentinel',
    PF_WI_ID: 'wi-sentinel',
    PF_PROFILE: 'profile-sentinel',
    PF_SESSION_ID: 'session-sentinel',
    PF_STATION_WORKSPACES: '["/workspace/sentinel"]',
    AIHUB_API_KEY: 'aihub-secret-sentinel',
    ANTHROPIC_API_KEY: 'anthropic-secret-sentinel',
    OPENAI_API_KEY: 'openai-secret-sentinel',
    PI_CODING_AGENT_DIR: '/home/operator/.pi/agent',
    CLAUDE_CONFIG_DIR: '/home/operator/.claude',
    CLAUDECODE: '1',
    NODE_ENV: 'test',
    ...extra,
  };
}

const forbiddenEnv = ['POLYFORGE_CONFIG_DIR', 'PF_STATION_PASSWORD', 'PI_WEB_PASSWORD', 'PF_STEP_TOKEN',
  'PF_TASK_TOKEN', 'PF_DAEMON_ID', 'PF_WI_ID', 'PF_PROFILE', 'PF_SESSION_ID', 'PF_STATION_WORKSPACES',
  'AIHUB_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'PI_CODING_AGENT_DIR', 'CLAUDE_CONFIG_DIR', 'CLAUDECODE'];
const secretValues = ['station-secret-sentinel', 'web-secret-sentinel', 'step-token-sentinel', 'task-token-sentinel',
  'aihub-secret-sentinel', 'anthropic-secret-sentinel', 'openai-secret-sentinel', '/state/config-secret'];

function assertIsolatedEnv(env: Record<string, string>, base: NodeJS.ProcessEnv, state: string, cwd: string): void {
  for (const name of forbiddenEnv) assert.equal(Object.hasOwn(env, name), false, name);
  assert.equal(env.PATH, base.PATH);
  assert.equal(env.TZ, 'zone-sentinel');
  assert.equal(env.LC_DRAFT_SENTINEL, 'lc-ok');
  assert.equal(env.HOME, base.HOME);
  assert.equal(env.USER, base.USER);
  assert.equal(env.LOGNAME, base.LOGNAME);
  assert.equal(env.SHELL, base.SHELL);
  for (const name of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME'] as const) {
    assert.equal(env[name], base[name], name);
  }
  assert.ok(env.TMPDIR && env.TMPDIR.startsWith(state + '/') && env.TMPDIR !== base.TMPDIR, 'TMPDIR must be isolated under state');
  assert.ok(env.NODE_COMPILE_CACHE && env.NODE_COMPILE_CACHE.startsWith(state + '/'));
  assert.equal(env.PWD, cwd);
  for (const value of Object.values(env)) {
    for (const secret of secretValues) assert.ok(!value.includes(secret), `leaked ${secret}`);
  }
}

async function fakeHarness(t: TestContext, body: string, log?: string): Promise<string> {
  const dir = await tempDir(t, 'draft-chat-bin-');
  const bin = join(dir, 'fake.mjs');
  const logLine = log === undefined ? ''
    : `appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv, prompt, cwd: process.cwd(), env: process.env }) + '\\n');\n`;
  await writeFile(bin, `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const argv = process.argv.slice(2);
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
${logLine}${body}
`, { mode: 0o755 });
  return bin;
}

async function launches(file: string): Promise<Array<{ argv: string[]; prompt: string; cwd: string; env: Record<string, string> }>> {
  const text = await readFile(file, 'utf8');
  return text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function containsSeq(args: readonly string[], ...seq: string[]): boolean {
  for (let i = 0; i + seq.length <= args.length; i++) {
    if (seq.every((item, j) => args[i + j] === item)) return true;
  }
  return false;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitText(path: string): Promise<string> {
  for (let i = 0; i < 200; i++) {
    try {
      const text = (await readFile(path, 'utf8')).trim();
      if (text !== '') return text;
    } catch {
      // not written yet
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${path}`);
}

function makeRequest(cwd: string, state: string, bin: string | undefined, over: Partial<DraftChatRequest> = {}): DraftChatRequest {
  return {
    candidates: ['pi:m'],
    system: 'system',
    prompt: 'prompt',
    cwd,
    signal: new AbortController().signal,
    executable: harness => harness === 'pi' ? bin : undefined,
    baseEnv: baseEnv(),
    state,
    ...over,
  };
}

test('pi draft chat runs one-shot with no tools, isolated env and stdin prompt', T, async t => {
  const cwd = await tempDir(t, 'draft-chat-cwd-');
  const state = await tempDir(t, 'draft-chat-state-');
  const log = join(await tempDir(t, 'draft-chat-log-'), 'launch.jsonl');
  const bin = await fakeHarness(t, `
process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Hel' } }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Hello\\nworld' }] } }) + '\\n');
`, log);
  const base = baseEnv();
  const system = 'You are a restricted draft helper.';
  const prompt = `Describe the draft; $(touch /tmp/should-not-exist) ' " and $HOME`;
  const result = await draftChat({ ...makeRequest(cwd, state, bin, { baseEnv: base }), candidates: [' pi:m1:high '], system, prompt });
  assert.deepEqual(result, { text: 'Hello\nworld', candidate: 'pi:m1:high' });
  const [launch] = await launches(log);
  assert.deepEqual(launch!.argv, ['-p', '--mode', 'json', '--no-session', '--offline', '--no-extensions',
    '--no-approve', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-tools', '--no-context-files',
    '--model', 'm1', '--thinking', 'high', '--system-prompt', system]);
  assert.equal(launch!.prompt, prompt);
  assert.equal(launch!.cwd, cwd);
  assert.ok(!launch!.argv.includes('rpc') && !launch!.argv.includes('--tools'));
  assertIsolatedEnv(launch!.env, base, state, cwd);
});

test('claude draft chat uses no-tools isolation, stream-json result text and isolated env', T, async t => {
  const cwd = await tempDir(t, 'draft-chat-cwd-');
  const state = await tempDir(t, 'draft-chat-state-');
  const log = join(await tempDir(t, 'draft-chat-log-'), 'launch.jsonl');
  const bin = await fakeHarness(t, `
process.stdout.write(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'earlier' }] } }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'claude result\\nsecond line' }) + '\\n');
`, log);
  const base = baseEnv();
  const system = 'Restricted system';
  const result = await draftChat({
    ...makeRequest(cwd, state, undefined, { baseEnv: base, executable: h => h === 'claude' ? bin : undefined }),
    candidates: ['claude:claude-model:low'], system,
  });
  assert.deepEqual(result, { text: 'claude result\nsecond line', candidate: 'claude:claude-model:low' });
  const [launch] = await launches(log);
  assert.equal(launch!.argv[0], '-p');
  const iso = claudeIsolationArgs();
  assert.deepEqual(launch!.argv.slice(1, 1 + iso.length), iso);
  assert.ok(containsSeq(launch!.argv, '--output-format', 'stream-json'));
  assert.ok(containsSeq(launch!.argv, '--verbose'));
  assert.ok(containsSeq(launch!.argv, '--no-session-persistence'));
  assert.ok(containsSeq(launch!.argv, '--model', 'claude-model'));
  assert.ok(containsSeq(launch!.argv, '--effort', 'low'));
  assert.ok(containsSeq(launch!.argv, '--tools', ''));
  assert.ok(containsSeq(launch!.argv, '--allowedTools', ''));
  assert.ok(containsSeq(launch!.argv, '--permission-mode', 'dontAsk'));
  assert.ok(containsSeq(launch!.argv, '--permission-prompts', 'none'));
  assert.ok(containsSeq(launch!.argv, '--strict-mcp-config'));
  assert.ok(containsSeq(launch!.argv, '--disable-slash-commands'));
  assert.ok(containsSeq(launch!.argv, '--system-prompt', system));
  for (const banned of ['Bash', 'Read', 'Write', 'Edit', '--resume', '--continue', '--session-id', '--input-format',
    '--dangerously-skip-permissions', 'bypassPermissions']) {
    assert.ok(!launch!.argv.some(arg => arg.includes(banned)), banned);
  }
  assert.equal(launch!.prompt, 'prompt');
  assert.equal(launch!.cwd, cwd);
  assertIsolatedEnv(launch!.env, base, state, cwd);
  for (const [name, value] of Object.entries(claudeIsolationEnv())) assert.equal(launch!.env[name], value, name);
});

test('owner variables pass only to pi and remain subject to the task environment whitelist', T, async t => {
  const cwd = await tempDir(t, 'draft-chat-cwd-');
  const state = await tempDir(t, 'draft-chat-state-');
  const log = join(await tempDir(t, 'draft-chat-log-'), 'launch.jsonl');
  const ok = JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } });
  const piBin = await fakeHarness(t, `process.stdout.write(${JSON.stringify(ok)} + '\\n');`, log);
  const claudeBin = await fakeHarness(t, `process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' }) + '\\n');`, log);
  const variables = {
    OWN_PI_FLAG: 'owner-pi-on',
    'BAD-NAME': 'x',
    PF_TASK_TOKEN: 'spoofed-owner-token',
    POLYFORGE_CONFIG_DIR: '/spoofed/config',
  };
  const base = baseEnv();
  const piResult = await draftChat(makeRequest(cwd, state, piBin, { baseEnv: base, variables }));
  assert.equal(piResult.candidate, 'pi:m');
  const claudeResult = await draftChat(makeRequest(cwd, state, undefined, {
    baseEnv: base, variables, candidates: ['claude:m'], executable: h => h === 'claude' ? claudeBin : undefined,
  }));
  assert.equal(claudeResult.candidate, 'claude:m');
  const [piLaunch, claudeLaunch] = await launches(log);
  assert.equal(piLaunch!.env.OWN_PI_FLAG, 'owner-pi-on');
  assert.equal(Object.hasOwn(piLaunch!.env, 'BAD-NAME'), false);
  assert.equal(Object.hasOwn(piLaunch!.env, 'PF_TASK_TOKEN'), false);
  assert.equal(Object.hasOwn(piLaunch!.env, 'POLYFORGE_CONFIG_DIR'), false);
  assert.equal(Object.hasOwn(claudeLaunch!.env, 'OWN_PI_FLAG'), false);
  assert.equal(Object.hasOwn(claudeLaunch!.env, 'PF_TASK_TOKEN'), false);
  assert.equal(Object.hasOwn(claudeLaunch!.env, 'POLYFORGE_CONFIG_DIR'), false);
  for (const launch of [piLaunch!, claudeLaunch!]) {
    for (const value of Object.values(launch.env)) {
      for (const secret of [...secretValues, 'spoofed-owner-token', '/spoofed/config']) {
        assert.ok(!value.includes(secret), `leaked ${secret}`);
      }
    }
  }
});

test('candidate chain skips invalid and unavailable entries and falls back after failure', T, async t => {
  const cwd = await tempDir(t, 'draft-chat-cwd-');
  const state = await tempDir(t, 'draft-chat-state-');
  const log = join(await tempDir(t, 'draft-chat-log-'), 'launch.jsonl');
  const bin = await fakeHarness(t, `
const model = argv[argv.indexOf('--model') + 1];
if (model === 'fail') {
  process.stderr.write('upstream 503\\n');
  process.exit(3);
}
process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'good ' + model }] } }) + '\\n');
`, log);
  const calls: string[] = [];
  const result = await draftChat({
    ...makeRequest(cwd, state, bin, {
      candidates: ['no-prefix', 'claude:missing', 'antigravity:gemini-4-neon-low', 'pi:fail:low', 'pi:good:high'],
      executable: harness => { calls.push(harness); return harness === 'claude' ? undefined : bin; },
    }),
  });
  assert.deepEqual(result, { text: 'good good', candidate: 'pi:good:high' });
  assert.deepEqual(calls, ['claude', 'pi', 'pi']);
  assert.deepEqual((await launches(log)).map(entry => entry.argv[entry.argv.indexOf('--model') + 1]), ['fail', 'good']);
});

test('draft chat rejects empty, invalid, unavailable, failed and pre-aborted requests clearly', T, async t => {
  const cwd = await tempDir(t, 'draft-chat-cwd-');
  const state = await tempDir(t, 'draft-chat-state-');
  let calls = 0;
  const never = () => { calls++; return undefined; };
  await assert.rejects(draftChat(makeRequest(cwd, state, undefined, { candidates: [], executable: never })),
    /未配置.*host\.default_models|不可用/);
  assert.equal(calls, 0);
  await assert.rejects(draftChat(makeRequest(cwd, state, undefined, { candidates: ['no-prefix', 'codex:x'], executable: never })),
    (err: unknown) => { const message = (err as Error).message; return /不可用/.test(message) && /no-prefix/.test(message) && /codex:x/.test(message); });
  assert.equal(calls, 0);
  const bin = await fakeHarness(t, `process.stderr.write('boom-fail\\n'); process.exit(1);`);
  await assert.rejects(draftChat(makeRequest(cwd, state, bin, { candidates: ['pi:a', 'pi:b'] })),
    (err: unknown) => { const message = (err as Error).message; return /不可用/.test(message) && /pi:a/.test(message) && /pi:b/.test(message) && /boom-fail/.test(message); });
  const ac = new AbortController();
  ac.abort();
  let started = false;
  await assert.rejects(draftChat(makeRequest(cwd, state, bin, {
    candidates: ['pi:x'], signal: ac.signal, executable: () => { started = true; return bin; },
  })), err => (err as Error).name === 'AbortError');
  assert.equal(started, false);
});

test('abort kills the whole process group, cleans state and can be retried', T, async t => {
  const cwd = await tempDir(t, 'draft-chat-cwd-');
  const state = await tempDir(t, 'draft-chat-state-');
  const pidFile = join(await tempDir(t, 'draft-chat-pid-'), 'pids');
  const log = join(await tempDir(t, 'draft-chat-log-'), 'models.log');
  const slow = await fakeHarness(t, `
const { writeFileSync } = await import('node:fs');
const { spawn } = await import('node:child_process');
appendFileSync(${JSON.stringify(log)}, argv[argv.indexOf('--model') + 1] + '\\n');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
writeFileSync(${JSON.stringify(pidFile)}, process.pid + ' ' + child.pid);
setInterval(() => {}, 1000);
`);
  const ac = new AbortController();
  const pending = draftChat(makeRequest(cwd, state, slow, { candidates: ['pi:slow', 'pi:fast'], signal: ac.signal }));
  const rejected = assert.rejects(pending, err => (err as Error).name === 'AbortError');
  const pids = (await waitText(pidFile)).split(' ').map(Number);
  ac.abort();
  await rejected;
  assert.ok(pids.length === 2 && pids.every(pid => !alive(pid)), `processes left alive: ${pids.filter(alive)}`);
  assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), ['slow']);
  assert.deepEqual((await readdir(state)).filter(name => name.startsWith('draft-chat-')), []);
  const good = await fakeHarness(t, `
process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'retry ok' }] } }) + '\\n');
`);
  const result = await draftChat(makeRequest(cwd, state, good));
  assert.deepEqual(result, { text: 'retry ok', candidate: 'pi:m' });
});

test('timeout kills the process group and falls back to the next candidate', T, async t => {
  const cwd = await tempDir(t, 'draft-chat-cwd-');
  const state = await tempDir(t, 'draft-chat-state-');
  const pidFile = join(await tempDir(t, 'draft-chat-pid-'), 'pids');
  const log = join(await tempDir(t, 'draft-chat-log-'), 'models.log');
  const bin = await fakeHarness(t, `
const { writeFileSync } = await import('node:fs');
const model = argv[argv.indexOf('--model') + 1];
appendFileSync(${JSON.stringify(log)}, model + '\\n');
if (model === 'slow') {
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  writeFileSync(${JSON.stringify(pidFile)}, process.pid + ' ' + child.pid);
  setInterval(() => {}, 1000);
} else {
  process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'fast reply' }] } }) + '\\n');
}
`);
  const result = await draftChat(makeRequest(cwd, state, bin, {
    candidates: ['pi:slow', 'pi:fast'], timeoutMs: 700,
  }));
  assert.deepEqual(result, { text: 'fast reply', candidate: 'pi:fast' });
  assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), ['slow', 'fast']);
  const pids = (await waitText(pidFile)).split(' ').map(Number);
  assert.ok(pids.length === 2 && pids.every(pid => !alive(pid)), `processes left alive: ${pids.filter(alive)}`);
  assert.deepEqual((await readdir(state)).filter(name => name.startsWith('draft-chat-')), []);
});

test('parser accepts plain text and fallback JSON shapes', T, async t => {
  const cwd = await tempDir(t, 'draft-chat-cwd-');
  const state = await tempDir(t, 'draft-chat-state-');
  const plain = await fakeHarness(t, `process.stdout.write('first line\\nsecond line\\n');`);
  assert.equal((await draftChat(makeRequest(cwd, state, plain))).text, 'first line\nsecond line');
  const delta = await fakeHarness(t, `
process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'delta reply' } }) + '\\n');
`);
  assert.equal((await draftChat(makeRequest(cwd, state, delta))).text, 'delta reply');
  const claudeAssistant = await fakeHarness(t, `
process.stdout.write(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'assistant only' }] } }) + '\\n');
`);
  const result = await draftChat(makeRequest(cwd, state, undefined, {
    candidates: ['claude:m'], executable: h => h === 'claude' ? claudeAssistant : undefined,
  }));
  assert.equal(result.text, 'assistant only');
});

test('pi terminal event sequences yield one reply for plain text and JSON proposals', T, async t => {
  const cwd = await tempDir(t, 'draft-chat-cwd-');
  const state = await tempDir(t, 'draft-chat-state-');
  const proposal = JSON.stringify({ reply: '可应用', draft: { name: 'sample', body: 'text' } });
  const cases: Array<{ types: string[]; text: string; error?: string }> = [
    { types: ['message_end', 'turn_end', 'agent_end'], text: 'one reply' },
    { types: ['message_end', 'turn_end', 'agent_end'], text: proposal },
    { types: ['turn_end'], text: 'turn only' },
    { types: ['message_end'], text: 'message only' },
    { types: ['agent_end'], text: 'agent only' },
    { types: ['message_end', 'turn_end', 'agent_end'], text: '', error: 'turn failed' },
  ];
  for (const item of cases) {
    const message = { role: 'assistant', content: item.text ? [{ type: 'text', text: item.text }] : [], ...(item.error ? { stopReason: 'error', errorMessage: item.error } : {}) };
    const events = item.types.map(type => type === 'agent_end' ? { type, messages: [message], willRetry: false } : { type, message, toolResults: [] });
    const bin = await fakeHarness(t, `for (const event of ${JSON.stringify(events)}) process.stdout.write(JSON.stringify(event) + '\\n');`);
    const request = makeRequest(cwd, state, bin);
    if (item.error) await assert.rejects(draftChat(request), new RegExp(item.error));
    else {
      const result = await draftChat(request);
      assert.equal(result.text, item.text);
      if (item.text === proposal) assert.deepEqual(JSON.parse(result.text), JSON.parse(proposal));
    }
  }
});

test('parser rejects nonzero exits, empty output, provider errors, malformed JSON and overlong lines', T, async t => {
  const cwd = await tempDir(t, 'draft-chat-cwd-');
  const state = await tempDir(t, 'draft-chat-state-');
  const cases: Array<{ candidate: string; body: string; pattern: RegExp }> = [
    { candidate: 'pi:m', body: `process.exit(4);`, pattern: /exit status 4/ },
    { candidate: 'pi:m', body: ``, pattern: /empty response/ },
    { candidate: 'pi:m', body: `process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'provider exploded', content: [] } }) + '\\n');`, pattern: /provider exploded/ },
    { candidate: 'claude:m', body: `process.stdout.write(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'quota exceeded' }) + '\\n');`, pattern: /quota exceeded/ },
    { candidate: 'pi:m', body: `process.stdout.write('{broken json\\n');`, pattern: /malformed JSON output line/ },
  ];
  for (const item of cases) {
    const bin = await fakeHarness(t, item.body);
    await assert.rejects(draftChat(makeRequest(cwd, state, undefined, {
      candidates: [item.candidate], executable: () => bin,
    })), (err: unknown) => { const message = (err as Error).message; return item.pattern.test(message) && message.includes(item.candidate.split(':')[0]!); }, item.body);
  }
  const huge = await fakeHarness(t, `process.stdout.write('x'.repeat(4 * 1024 * 1024 + 64) + '\\n');`);
  await assert.rejects(draftChat(makeRequest(cwd, state, huge)), /exceeded \d+ bytes/);
});

test('draft chat source never opens ordinary sessions, interactive mode or process.env', async () => {
  const source = await readFile(new URL('./draft-chat.ts', import.meta.url), 'utf8');
  assert.ok(!source.includes('process.env'));
  for (const banned of ['SessionHost', 'createPiAdapter', 'createClaudeAdapter', 'interactive', 'rpc',
    'taskEnvironment', 'POLYFORGE_CONFIG_DIR', 'PI_CODING_AGENT_DIR', 'CLAUDE_CONFIG_DIR']) {
    assert.ok(!source.includes(banned), banned);
  }
});
