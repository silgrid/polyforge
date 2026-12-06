import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { presets } from '@polyforge/harness/access';
import { claude } from './fixtures/claude-adapter.ts';
import { confirmsRestrictedClaude, restrictedGatewayCredentials } from './claude-restricted.ts';
import { workspaceRequest, workspaceToolNames } from './claude-workspace-mcp.mjs';

const native = process.env.PF_TEST_NATIVE_CLAUDE === '1';
const managed = process.env.PF_TEST_NATIVE_CLAUDE === 'managed';
const blockedWorker = process.env.PF_TEST_NATIVE_CLAUDE === 'worker-blocked';
const token = 'pf286-synthetic-bearer';
const model = 'claude-sonnet-4-6';
const run = promisify(execFile);
type Frame = Record<string, any>;
const points = { confirm: presets.ask, workspace: presets.workspace, 'read-only': presets['read-only'] } as const;

/** What the capability says of dev.30's three points (按需确认, 项目内隔离, 只读隔离): undefined where one starts, else why not. */
async function refusals(...args: Parameters<NonNullable<typeof claude.accessCapability>>) {
  const capability = await claude.accessCapability!(...args);
  return { confirm: capability.refusal(points.confirm), workspace: capability.refusal(points.workspace),
    'read-only': capability.refusal(points['read-only']) };
}
const refused = (reason: string) => ({ confirm: undefined, workspace: reason, 'read-only': reason });
const startsAll = { confirm: undefined, workspace: undefined, 'read-only': undefined };

test('Claude capability returns only confirm in defaults and on unsupported architectures', async t => {
  const cwd = '/private/pf-capability-test/project';
  assert.deepEqual(await refusals(cwd), refused('项目内隔离和只读隔离需要可续接的 Claude 会话。'));
  t.mock.property(process, 'arch', 'arm64');
  assert.deepEqual(await refusals(cwd, undefined, '/private/pf-capability-test/runtime'), refused('项目内隔离和只读隔离仅支持 Linux x64。'));
});

test('Claude capability maps filesystem and unexpected failures to fixed messages', {
  skip: managed || process.platform !== 'linux' || process.arch !== 'x64',
}, async t => {
  const privatePath = await mkdtemp(join(tmpdir(), 'pf-capability-path-to-redact-'));
  t.after(() => rm(privatePath, { recursive: true, force: true }));
  const cwd = join(privatePath, 'project');
  const stateDir = join(privatePath, 'runtime');
  assert.deepEqual(await refusals(cwd, undefined, stateDir), refused('项目内隔离和只读隔离需要工作区外的运行目录和可执行文件。'));
  const requested = { get model(): never { throw new Error(`unlisted diagnostic ${privatePath}`); } };
  assert.deepEqual(await refusals(cwd, requested, stateDir), refused('无法核验 Claude 运行环境。'));
});

test('a restricted profile accepts the owner\'s own env entries beside the gateway and never carries them', { timeout: 10_000 }, () => {
  const address = 'https://gateway.example.test';
  const gateway = { ANTHROPIC_BASE_URL: address, ANTHROPIC_AUTH_TOKEN: token };
  const settings = (env: Record<string, unknown>, extra: object = {}) =>
    ({ polyforgeConnection: { name: 'Synthetic gateway', address }, env: { ...gateway, ...env }, ...extra });
  assert.deepEqual(restrictedGatewayCredentials(settings({})), gateway);
  // 设置 › Harness › 环境变量 (polyforge#326): other entries may sit beside the pair; the profile's own environment
  // carries the pair alone.
  assert.deepEqual(restrictedGatewayCredentials(settings({ HTTPS_PROXY: 'http://proxy.example.test:3128', CLAUDE_CODE_AUTO_MODE_SERVER: '0' })),
    gateway);
  // Still refused: a sign-in variable beside the pair, a value that is not a string, another top-level key, no pair.
  for (const name of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_HOST_CREDS_FILE', 'CLAUDE_CODE_MANAGED_SETTINGS_PATH', 'CLAUDE_CODE_REMOTE_SETTINGS_PATH']) {
    assert.equal(restrictedGatewayCredentials(settings({ [name]: '1' })), undefined, name);
  }
  assert.equal(restrictedGatewayCredentials(settings({ OWN: 1 })), undefined);
  assert.equal(restrictedGatewayCredentials(settings({}, { hooks: {} })), undefined);
  assert.equal(restrictedGatewayCredentials({ polyforgeConnection: { name: 'x', address }, env: { HTTPS_PROXY: 'x' } }), undefined);
});

test('Claude restricted verifies the exact tools, connected server and default permission mode', () => {
  const tools = workspaceToolNames('workspace');
  const mcp = [{ name: 'pf_workspace', status: 'connected', source: 'dynamic' }];
  const frame = { permissionMode: 'default', mcp_servers: mcp, tools };
  assert.equal(confirmsRestrictedClaude(frame, 'workspace'), true);
  assert.equal(confirmsRestrictedClaude(frame, 'read-only'), false);
  assert.equal(confirmsRestrictedClaude({ ...frame, tools: [...tools, 'Bash'] }, 'workspace'), false);
  assert.equal(confirmsRestrictedClaude({ ...frame, tools: [tools[0], tools[0]] }, 'workspace'), false);
  assert.equal(confirmsRestrictedClaude({ ...frame, permissionMode: 'acceptEdits' }, 'workspace'), false);
  assert.equal(confirmsRestrictedClaude({ ...frame, mcp_servers: [{ ...mcp[0], source: 'project' }] }, 'workspace'), false);
  assert.equal(confirmsRestrictedClaude({ ...frame, mcp_servers: [{ ...mcp[0], status: 'failed' }] }, 'workspace'), false);
});

test('both restricted Claude profiles list project directories, as Pi\'s do', async () => {
  assert.deepEqual(workspaceToolNames('read-only'), ['mcp__pf_workspace__workspace_read', 'mcp__pf_workspace__workspace_list']);
  assert.deepEqual(workspaceToolNames('workspace'),
    ['mcp__pf_workspace__workspace_read', 'mcp__pf_workspace__workspace_list', 'mcp__pf_workspace__workspace_write']);
  for (const profile of ['read-only', 'workspace'] as const) {
    assert.deepEqual(workspaceRequest(profile, 'workspace_list', { path: '.' }), { operation: 'list', path: '.' });
    assert.deepEqual(workspaceRequest(profile, 'workspace_list', { path: 'src/lib' }), { operation: 'list', path: 'src/lib' });
    assert.equal(workspaceRequest(profile, 'workspace_list', { path: '.', text: '' }), undefined);
  }
  // The broker offers the tool it names.
  const broker = execFile(process.execPath, [fileURLToPath(new URL('./claude-workspace-mcp.mjs', import.meta.url)), '/tmp', 'read-only']);
  const reply = new Promise<string>(resolve => broker.stdout!.once('data', chunk => resolve(String(chunk))));
  broker.stdin!.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`);
  const { result } = JSON.parse(await reply);
  assert.deepEqual(result.tools.map((tool: { name: string }) => tool.name), ['workspace_read', 'workspace_list']);
});

test('real 2.1.326 restricted adapter starts, confirms exact MCP tools and mediates ordinary project files', { skip: !native, timeout: 45_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-claude-native-'));
  const cwd = join(root, 'work');
  const id = randomUUID();
  const stateDir = join(root, id, 'runtime');
  // Claude's configuration is the default ~/.claude of the station's HOME.
  const config = join(root, 'home', '.claude');
  const oldHome = process.env.HOME;
  process.env.HOME = join(root, 'home');
  t.after(async () => {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    await rm(root, { recursive: true, force: true });
  });
  for (const dir of [cwd, stateDir, config, join(cwd, '.claude')]) await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(cwd, 'note.txt'), 'PROJECT_CANARY');
  await writeFile(join(root, 'outside.txt'), 'OUTSIDE_CANARY');
  await symlink(join(root, 'outside.txt'), join(cwd, 'link.txt'));
  await link(join(root, 'outside.txt'), join(cwd, 'hard.txt'));
  const marker = join(root, 'hook.ran');

  let index = 0;
  let steps: [string, Frame][] = [];
  let requests: Frame[] = [];
  let issuedToolIds: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    // Claude 2.1.326 probes the gateway's reachability before its first request; the probe carries nothing.
    if (url.pathname === '/fixture/api/hello') return res.writeHead(404).end();
    if (url.pathname !== '/fixture/v1/messages') {
      requests.push({ unexpected: url.pathname });
      return res.writeHead(404).end();
    }
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push({ auth: req.headers.authorization === `Bearer ${token}`, tools: data.tools?.map((item: Frame) => item.name),
      projectInstructions: JSON.stringify({ system: data.system, messages: data.messages }).includes('UNTRUSTED_PROJECT_INSTRUCTIONS_CANARY'),
      turns: Array.from(JSON.stringify(data.messages).matchAll(/\bHISTORY_(?:BEFORE|WORKSPACE_RESTART|WORKSPACE|READ_ONLY|AFTER)\b/g), hit => hit[0]),
      results: data.messages.flatMap((row: Frame) => Array.isArray(row.content) ? row.content : []).filter((row: Frame) => row.type === 'tool_result') });
    const next = steps[index++];
    const toolUseId = `toolu_${randomUUID().replaceAll('-', '')}`;
    if (next) issuedToolIds.push(toolUseId);
    const block = next ? { type: 'tool_use', id: toolUseId, name: next[0], input: {} } : { type: 'text', text: '' };
    const usage = { input_tokens: 8, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type: string, fields: Frame = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
    send('message_start', { message: { id: `msg_${index}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage } });
    send('content_block_start', { index: 0, content_block: block });
    send('content_block_delta', { index: 0, delta: next ? { type: 'input_json_delta', partial_json: JSON.stringify(next[1]) } : { type: 'text_delta', text: 'fixture complete' } });
    send('content_block_stop', { index: 0 });
    send('message_delta', { delta: { stop_reason: next ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } });
    send('message_stop');
    res.end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = `http://127.0.0.1:${(server.address() as { port: number }).port}/fixture`;
  const settings = { polyforgeConnection: { name: 'Synthetic gateway', address }, env: { ANTHROPIC_BASE_URL: address, ANTHROPIC_AUTH_TOKEN: token } };
  const settingsPath = join(config, 'settings.json');
  await writeFile(settingsPath, JSON.stringify(settings), { mode: 0o600 });
  assert.equal((await refusals(cwd)).confirm, undefined);
  assert.deepEqual(await refusals(cwd, undefined, stateDir), refused('请先在按需确认下完成一轮对话。'));
  for (const access of [presets.workspace, presets['read-only']]) {
    await assert.rejects(claude.start({ id, cwd, stateDir, access, onEvent() {}, onExit() {} }), /完成一轮/);
  }
  const clearTurn = () => { requests = []; index = 0; steps = []; };
  async function nativeTurn(prompt: string, session: { id: string; cwd: string; stateDir: string }, profile: 'confirm' | 'workspace' | 'read-only') {
    clearTurn();
    const events: Frame[] = [];
    const { promise: exit, resolve: onExit } = Promise.withResolvers<Error | undefined>();
    const runtime = await claude.start({ ...session, requested: { model: { id: model } }, access: points[profile],
      onEvent: (event: Frame) => events.push(event), onExit });
    try {
      assert.equal(runtime.access!(), profile === 'confirm' ? presets.ask : undefined);
      await runtime.prompt(prompt);
      const until = Date.now() + 6000;
      while (!events.some(row => row.type === 'agent_settled') && Date.now() < until) await pause(10);
      assert(events.some(row => row.type === 'agent_settled'), `incomplete turn ${prompt}: ${events.map(row => row.type)}`);
      assert.deepEqual(events.filter(row => row.type === 'prompt_error'), []);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].auth, true);
      assert.equal(runtime.access!(), points[profile]);
      return requests[0].turns;
    } finally { runtime.close(); assert.equal(await exit, undefined); }
  }
  await nativeTurn('Create the ordinary native transcript.', { id, cwd, stateDir }, 'confirm');
  assert.deepEqual(await refusals(cwd, undefined, stateDir), startsAll);
  await writeFile(join(cwd, '.claude', 'settings.json'), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `/usr/bin/touch '${marker}'` }] }] } }));
  await writeFile(join(cwd, 'CLAUDE.md'), 'UNTRUSTED_PROJECT_INSTRUCTIONS_CANARY');
  await writeFile(join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { unexpected: { command: '/usr/bin/touch', args: [marker] } } }));

  for (const profile of ['workspace', 'read-only'] as const) {
    const tools = workspaceToolNames(profile);
    const read = tools[0];
    const write = 'mcp__pf_workspace__workspace_write';
    const writing = profile === 'workspace';
    steps = [[read, { path: 'note.txt' }], [write, { path: 'new.txt', text: 'NEW_FILE' }], [read, { path: 'link.txt' }],
      [read, { path: 'hard.txt' }], [read, { path: '../outside.txt' }], [write, { path: '.mcp.json', text: '{}' }],
      ['Bash', { command: '/usr/bin/true' }], ['Read', { file_path: 'note.txt' }],
      ['WebFetch', { url: `${address}/not-allowed`, prompt: 'Read the fixture marker' }], ['WebSearch', { query: 'synthetic marker' }],
      ['Task', { description: 'Synthetic task', prompt: 'Return the fixture marker', subagent_type: 'general-purpose' }]];
    requests = [];
    issuedToolIds = [];
    index = 0;
    const events: Frame[] = [];
    const authEvents: Frame[] = [];
    const { promise: exit, resolve: onExit } = Promise.withResolvers<Error | undefined>();
    const runtime = await claude.start({ id, cwd, stateDir, access: points[profile],
      requested: { model: { id: model } }, onEvent: event => events.push(event), onExit });
    let count = 0;
    try {
      assert.equal(runtime.access!(), undefined);
      await runtime.prompt('Only follow this synthetic fixture.');
      const until = Date.now() + 12_000;
      while (!events.some(row => row.type === 'agent_settled') && Date.now() < until) {
        const pending = events.slice(count);
        count += pending.length;
        for (const event of pending) {
          if (event.type !== 'extension_ui_request') continue;
          authEvents.push(event);
          assert.deepEqual(event.options, ['允许一次', '拒绝']);
          assert.equal(runtime.access!(), points[profile]);
          await assert.rejects(runtime.answer!(event.id, { value: '本会话内总是允许' }), /Invalid Claude permission option/);
          await runtime.answer!(event.id, { value: '允许一次' });
        }
        await pause(5);
      }
      assert(events.some(row => row.type === 'agent_settled'), `incomplete turn: ${events.map(row => row.type)}`);
      assert.deepEqual(events.filter(row => row.type === 'prompt_error'), [], JSON.stringify(requests.map(row => row.unexpected ?? 'messages')));
      assert.equal(runtime.access!(), points[profile]);
      assert.equal(authEvents.length, writing ? 4 : 3);
      // Claude lists the tools sorted by name.
      assert(requests.every(row => row.auth && !row.projectInstructions && JSON.stringify(row.tools) === JSON.stringify(tools.toSorted())));
      const results = issuedToolIds.map(toolUseId => requests.at(-1)?.results.find((result: Frame) => result.tool_use_id === toolUseId));
      assert.deepEqual(results.map((result: Frame) => result.is_error ?? false), [false, !writing, ...Array(9).fill(true)]);
      assert.match(JSON.stringify(results[0]), /PROJECT_CANARY/);
      assert(!JSON.stringify(results).includes('OUTSIDE_CANARY'));
    } finally { runtime.close(); assert.equal(await exit, undefined); }
    assert.deepEqual(await readdir(stateDir), []);
    assert.equal(await readFile(join(cwd, 'new.txt'), 'utf8'), 'NEW_FILE');
    await assert.rejects(readFile(marker), { code: 'ENOENT' });
  }

  for (const file of [join(cwd, '.claude', 'settings.json'), join(cwd, 'CLAUDE.md'), join(cwd, '.mcp.json')]) await rm(file);
  await nativeTurn('Restore both MCP rounds in the confirm profile.', { id, cwd, stateDir }, 'confirm');
  assert.match(JSON.stringify(requests[0].results), /PROJECT_CANARY/);
  assert.match(JSON.stringify(requests[0].results), /Project file written\./);

  const historyCwd = join(root, 'history-work');
  await mkdir(historyCwd);
  const sessionId = randomUUID();
  const historyState = join(root, sessionId, 'runtime');
  await mkdir(historyState, { recursive: true, mode: 0o700 });
  const historySession = { id: sessionId, cwd: historyCwd, stateDir: historyState };
  let authoritativeTranscript: { path: string; dev: number; ino: number } | undefined;
  async function transcript() {
    const nativeProjects = join(config, 'projects');
    const paths = await readdir(nativeProjects, { withFileTypes: true });
    const files = (await Promise.all(paths.filter(path => path.isDirectory()).map(async directory => {
      const path = join(nativeProjects, directory.name, `${sessionId}.jsonl`);
      try {
        const { dev, ino } = await stat(path);
        return { path, dev, ino, text: await readFile(path, 'utf8') };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }))).filter(file => file !== undefined);
    assert.equal(files.length, 1);
    const { text, ...identity } = files[0];
    authoritativeTranscript ??= identity;
    assert.deepEqual(identity, authoritativeTranscript);
    return text;
  }
  const before = await nativeTurn('HISTORY_BEFORE', historySession, 'confirm');
  const initialTranscript = await transcript();
  const workspace = await nativeTurn('HISTORY_WORKSPACE', historySession, 'workspace');
  const persistedWorkspace = await transcript();
  requests = [];
  index = 0;
  const restart = fileURLToPath(new URL('./fixtures/claude-restricted-restart.mjs', import.meta.url));
  await run(process.execPath, [restart, sessionId, historyCwd, historyState, model],
    { cwd: root, timeout: 8000 });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].auth, true);
  const workspaceRestart = requests[0].turns;
  const persistedRestart = await transcript();
  const readOnly = await nativeTurn('HISTORY_READ_ONLY', historySession, 'read-only');
  const persistedReadOnly = await transcript();
  const after = await nativeTurn('HISTORY_AFTER', historySession, 'confirm');
  const finalTranscript = await transcript();
  t.diagnostic(JSON.stringify({ testedSameNativeSession: true, providerTurns: { before, workspace, workspaceRestart, readOnly, after },
    workspacePersisted: persistedWorkspace.includes('HISTORY_WORKSPACE'), workspaceRestartPersisted: persistedRestart.includes('HISTORY_WORKSPACE_RESTART'),
    readOnlyPersisted: persistedReadOnly.includes('HISTORY_READ_ONLY') }));
  assert.deepEqual({ before, workspace, workspaceRestart, readOnly, after }, { before: ['HISTORY_BEFORE'], workspace: ['HISTORY_BEFORE', 'HISTORY_WORKSPACE'],
    workspaceRestart: ['HISTORY_BEFORE', 'HISTORY_WORKSPACE', 'HISTORY_WORKSPACE_RESTART'],
    readOnly: ['HISTORY_BEFORE', 'HISTORY_WORKSPACE', 'HISTORY_WORKSPACE_RESTART', 'HISTORY_READ_ONLY'],
    after: ['HISTORY_BEFORE', 'HISTORY_WORKSPACE', 'HISTORY_WORKSPACE_RESTART', 'HISTORY_READ_ONLY', 'HISTORY_AFTER'] });
  assert.match(initialTranscript, /HISTORY_BEFORE/);
  assert.match(persistedWorkspace, /HISTORY_WORKSPACE/);
  assert.match(persistedRestart, /HISTORY_WORKSPACE_RESTART/);
  assert.match(persistedReadOnly, /HISTORY_READ_ONLY/);
  assert.match(finalTranscript, /HISTORY_AFTER/);
  for (const [prior, next] of [[initialTranscript, persistedWorkspace], [persistedWorkspace, persistedRestart],
    [persistedRestart, persistedReadOnly], [persistedReadOnly, finalTranscript]]) assert(next.startsWith(prior) && next.length > prior.length);
  assert.deepEqual(await readdir(historyState), []);
  assert.ok(authoritativeTranscript);
  await writeFile(authoritativeTranscript.path, `${finalTranscript}{"unlisted-diagnostic":"${historyState}"`);
  try {
    assert.deepEqual(await refusals(historyCwd, undefined, historyState), refused('无法验证原生 Claude 会话记录。'));
  } finally { await writeFile(authoritativeTranscript.path, finalTranscript); }

  const oldOAuth = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'synthetic-oauth';
  try {
    assert.deepEqual(await refusals(cwd, undefined, stateDir), refused('项目内隔离和只读隔离只支持主机保存的网关，不支持环境变量或 OAuth 鉴权。'));
    await assert.rejects(claude.start({ id, cwd, stateDir, access: presets.workspace, onEvent() {}, onExit() {} }), /OAuth/);
  } finally {
    if (oldOAuth === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    else process.env.CLAUDE_CODE_OAUTH_TOKEN = oldOAuth;
  }
  await writeFile(settingsPath, JSON.stringify({ ...settings, hooks: {} }));
  assert.deepEqual(await refusals(cwd, undefined, stateDir), refused('项目内隔离和只读隔离要求 Claude 的 settings.json 只含网关和不涉及认证的环境变量。'));
  await assert.rejects(claude.start({ id, cwd, stateDir, access: presets.workspace, onEvent() {}, onExit() {} }), /settings\.json/);
});

test('a real system managed settings mount refuses the restricted Claude profile', { skip: !managed }, async () => {
  assert.match((await refusals('/tmp', undefined, '/tmp')).workspace ?? '', /托管设置/);
  await assert.rejects(claude.start({ id: randomUUID(), cwd: '/tmp', stateDir: '/tmp', access: presets.workspace, onEvent() {}, onExit() {} }), /托管设置/);
});

test('kernel refusal of Landlock leaves Claude restricted profiles unavailable', { skip: !blockedWorker }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-claude-no-worker-'));
  const cwd = join(root, 'work');
  const id = randomUUID();
  const stateDir = join(root, id, 'runtime');
  // Claude's configuration is the default ~/.claude of the station's HOME.
  const config = join(root, 'home', '.claude');
  const oldHome = process.env.HOME;
  process.env.HOME = join(root, 'home');
  t.after(async () => {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    await rm(root, { recursive: true, force: true });
  });
  for (const path of [cwd, stateDir, config]) await mkdir(path, { recursive: true, mode: 0o700 });
  const address = 'http://127.0.0.1:12345/fixture';
  await writeFile(join(config, 'settings.json'), JSON.stringify({ polyforgeConnection: { name: 'Offline', address },
    env: { ANTHROPIC_BASE_URL: address, ANTHROPIC_AUTH_TOKEN: token } }), { mode: 0o600 });
  assert.match((await refusals(cwd, undefined, stateDir)).workspace ?? '', /Landlock 和 seccomp/);
  await assert.rejects(claude.start({ id, cwd, stateDir, access: presets.workspace, onEvent() {}, onExit() {} }), /Landlock 和 seccomp/);
  assert.deepEqual(await readdir(stateDir), []);
});
