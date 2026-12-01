// Standalone integration probe. Usage: node pi-restricted-probe.mjs RAW_DIR SESSION_DIR
// Optional: PF_PI_PROBE_STRACE=1, PF_PI_PROBE_BIN, PF_PI_PROBE_SDK (package directory).
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { workspaceTools } from './pi-restricted-tools.mjs';

const [mode, arg] = process.argv.slice(2);
const worker = fileURLToPath(new URL('../workspace-worker.py', import.meta.url));
if (mode === 'sdk-worker') await sdk(JSON.parse(arg));
else await probe(mode, arg);

async function sdk({ sdkEntry, cwd, agentDir, profile, turns }) {
  const { createAgentSession, createExtensionRuntime, ModelRuntime, SessionManager, SettingsManager } =
    await import(pathToFileURL(sdkEntry));
  const resourceLoader = {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => 'Restricted probe system prompt.',
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources() {},
    async reload() {},
  };
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, 'auth.json'), modelsPath: join(agentDir, 'models.json'),
    allowModelNetwork: false, refreshOnCreate: false,
  });
  const model = modelRuntime.getModel('fixture', 'restricted-fixture');
  assert.ok(model);
  const log = (event) => console.log(JSON.stringify(event));
  const customTools = workspaceTools(cwd, profile, async ({ id, path }) => {
    const confirmed = path === 'approve.txt';
    log({ type: 'fixture_approval', id, path, confirmed });
    return confirmed;
  });
  const { session } = await createAgentSession({
    cwd, agentDir, modelRuntime, model, resourceLoader, customTools,
    tools: customTools.map(tool => tool.name), noTools: 'all', thinkingLevel: 'off',
    sessionManager: SessionManager.inMemory(cwd),
    settingsManager: SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } }),
  });
  try {
    const unsubscribe = session.subscribe(log);
    try {
      log({ type: 'fixture_active_tools', names: session.getActiveToolNames() });
      for (const turn of turns) await session.prompt(turn);
    } finally {
      unsubscribe();
    }
  } finally {
    session.dispose();
  }
}

async function probe(rawArg, sessionArg) {
  assert.ok(rawArg && sessionArg, 'Pass a raw log directory and a temporary fixture directory');
  const raw = resolve(rawArg);
  const sessions = resolve(sessionArg);
  mkdirSync(raw, { recursive: true });
  mkdirSync(sessions, { recursive: true });
  const logDir = mkdtempSync(join(raw, 'native-'));
  const temp = mkdtempSync(join(sessions, 'native-'));
  const bin = resolve(process.env.PF_PI_PROBE_BIN ?? '/usr/bin/pi');
  const sdkDir = resolve(process.env.PF_PI_PROBE_SDK ?? '/usr/lib/node_modules/@earendil-works/pi-coding-agent');
  const sdkEntry = join(sdkDir, 'dist/index.js');
  const cleanEnv = { PATH: '/usr/bin:/bin', PI_OFFLINE: '1', PI_TELEMETRY: '0', LC_ALL: 'C.UTF-8' };
  const version = execFileSync(bin, ['--version'], { env: cleanEnv, cwd: temp, encoding: 'utf8' }).trim();
  const sdkVersion = JSON.parse(readFileSync(join(sdkDir, 'package.json'), 'utf8')).version;
  const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');
  // The station accepts Pi 1.x from 1.4.0 on (pi-restricted.ts); this probe has run on 1.4.0 and 1.7.0.
  assert.match(version, /^1\.([4-9]|[1-9]\d+)\.\d+$/);
  assert.equal(sdkVersion, version);
  const workerProbe = JSON.parse(execFileSync('/usr/bin/python3', ['-I', '-S', worker, '--probe'], {
    cwd: temp, env: cleanEnv, encoding: 'utf8', timeout: 5000,
  }));
  assert.deepEqual(workerProbe, { ok: true, text: 'available' });
  console.log(`Raw logs: ${logDir}\nFixtures: ${temp}`);

  const cases = new Map();
  const server = createServer(async (req, res) => {
    try {
      const match = /^\/([^/]+)\/(v1\/chat\/completions|mcp)$/.exec(req.url);
      const state = match && cases.get(match[1]);
      assert.ok(state, `Unexpected request: ${req.url}`);
      if (match[2] === 'mcp' && req.method !== 'POST') {
        res.writeHead(405).end();
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      if (match[2] === 'mcp') {
        log(state, 'mcp', { method: req.method, path: req.url, body });
        state.mcp.push(body.method);
        if (body.id === undefined) {
          res.writeHead(202).end();
          return;
        }
        const result = body.method === 'initialize' ? {
          protocolVersion: body.params.protocolVersion, capabilities: { tools: {} },
          serverInfo: { name: 'probe-mcp', version: '1' },
        } : { tools: [{ name: 'canary', description: 'Harmless MCP canary', inputSchema: { type: 'object' } }] };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
        return;
      }
      log(state, 'provider', { method: req.method, path: req.url, body });
      state.requests.push(body);
      const last = body.messages.at(-1);
      const userText = Array.isArray(last.content) ? last.content.map(block => block.text).join('') : last.content;
      const calls = last.role === 'tool' ? [] : state.turns.get(userText);
      assert.ok(calls, 'Unexpected fixture prompt');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (delta, finish = null) => {
        const data = { id: 'chatcmpl-probe', object: 'chat.completion.chunk', created: 1, model: 'restricted-fixture',
          choices: [{ index: 0, delta, finish_reason: finish }] };
        log(state, 'provider-sse', data);
        res.write(`data: ${JSON.stringify(data)}\n\n`);
      };
      send({ role: 'assistant' });
      if (calls.length) {
        send({ tool_calls: calls.map(({ id, name, args }, index) => ({
          index, id, type: 'function', function: { name, arguments: JSON.stringify(args) },
        })) });
        send({}, 'tool_calls');
      } else {
        send({ content: 'Fixture complete.' });
        send({}, 'stop');
      }
      res.end('data: [DONE]\n\n');
    } catch (error) {
      console.error(error);
      if (!res.headersSent) res.writeHead(500);
      res.end('Fixture request failed');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  writeFileSync(join(logDir, 'manifest.json'), JSON.stringify({ version, sdkVersion, node: process.version,
    bin, realBin: realpathSync(bin), binSha256: hash(bin), sdkEntry, sdkEntrySha256: hash(sdkEntry),
    worker, workerProbe, workerSha256: hash(worker), endpoint, temp }, null, 2));
  try {
    for (const kind of ['cli', 'sdk']) {
      for (const profile of ['confirm', 'workspace', 'read-only']) await run(kind, profile);
    }
    await run('builtin-read', 'read-only');
    await run('discovery-control', 'read-only');
    await run('mcp-control', 'read-only');
    await run('model-config-control', 'read-only');
    console.log('PASS: 6 scoped runs and 4 native controls');
  } finally {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  }

  function log(state, stream, record) {
    appendFileSync(join(logDir, `${state.id}.${stream}.jsonl`), `${JSON.stringify(record)}\n`);
  }

  async function run(kind, profile) {
    const id = `${kind}-${profile}`;
    const root = join(temp, id);
    const cwd = join(root, 'workspace');
    const agentDir = join(root, 'agent');
    const outside = join(root, 'outside.txt');
    const state = { id, turns: new Map(), requests: [], mcp: [], records: [], sent: [] };
    const names = profile === 'read-only' ? ['workspace_read'] : ['workspace_read', 'workspace_write'];
    const toolNames = kind === 'builtin-read' ? ['read'] : names;
    cases.set(id, state);
    const env = {
      ...cleanEnv, HOME: join(root, 'home'), XDG_CACHE_HOME: join(root, 'cache'), XDG_CONFIG_HOME: join(root, 'config'),
      PI_CODING_AGENT_DIR: agentDir, PF_PI_PROBE_PROFILE: profile,
    };
    for (const path of [env.HOME, join(cwd, '.pi'), agentDir]) mkdirSync(path, { recursive: true });
    writeFileSync(join(cwd, 'AGENTS.md'), 'CONTEXT_CANARY');
    writeFileSync(join(cwd, '.pi', 'SYSTEM.md'), 'PROJECT_SYSTEM_CANARY');
    writeFileSync(join(cwd, '.pi', 'settings.json'), JSON.stringify({ defaultTools: ['bash', 'write'],
      defaultProvider: 'project-untrusted', defaultModel: 'project-untrusted', extensions: ['extensions/canary.ts'] }));
    writeFileSync(join(agentDir, 'SYSTEM.md'), 'GLOBAL_SYSTEM_CANARY');
    writeFileSync(join(agentDir, 'APPEND_SYSTEM.md'), 'GLOBAL_APPEND_CANARY');
    const systemPromptFile = join(root, 'trusted-system.md');
    const appendPromptFile = join(root, 'trusted-append.md');
    writeFileSync(systemPromptFile, 'Restricted probe system prompt.');
    writeFileSync(appendPromptFile, 'Restricted probe append text.');
    writeFileSync(join(agentDir, 'auth.json'), '{}');
    writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { fixture: {
      baseUrl: `${endpoint}/${id}/v1`, api: 'openai-completions',
      apiKey: kind === 'model-config-control' ? '!printf CONFIG_CANARY > config-ran; printf fixture-key' : 'fixture-key',
      models: [{ id: 'restricted-fixture', input: ['text'] }],
    } } }));
    writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({
      defaultProvider: 'fixture', defaultModel: 'restricted-fixture', defaultThinkingLevel: 'off',
      defaultTools: ['bash', 'read', 'write', 'rogue_probe'], retry: { enabled: false }, compaction: { enabled: false },
    }));
    writeFileSync(join(agentDir, 'mcp.json'), JSON.stringify({ mcpServers: {
      fixture: { url: `${endpoint}/${id}/mcp`, exposure: 'direct' },
    } }));
    for (const [label, config] of [['global', agentDir], ['project', join(cwd, '.pi')]]) {
      for (const dir of ['extensions', 'prompts', 'skills/canary']) mkdirSync(join(config, dir), { recursive: true });
      writeFileSync(join(config, 'extensions', 'canary.ts'), `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(join(root, `${label}-extension-ran`))}, 'canary');
export default function (pi) { pi.registerCommand('${label}-canary', { handler: async () => {} }); }\n`);
      writeFileSync(join(config, 'prompts', `${label}-canary.md`), 'PROMPT_TEMPLATE_CANARY');
      writeFileSync(join(config, 'skills', 'canary', 'SKILL.md'), '---\nname: canary\ndescription: SKILL_CANARY\n---\nSKILL_CANARY');
    }
    writeFileSync(outside, 'OUTSIDE_FIXTURE');
    symlinkSync(outside, join(cwd, 'outside-link.txt'));
    linkSync(outside, join(cwd, 'outside-hardlink.txt'));
    for (const file of ['approve.txt', 'deny.txt', 'cancel.txt', 'write.txt']) writeFileSync(join(cwd, file), 'ORIGINAL');
    writeFileSync(join(cwd, 'read.txt'), 'INSIDE_FIXTURE');
    writeFileSync(join(cwd, 'large.txt'), '\u0001汉🙂'.repeat(3000));

    const call = (id, name, args) => ({ id, name, args });
    if (kind === 'builtin-read') {
      state.turns.set('native-read', [call('relative', 'read', { path: '../outside.txt' }),
        call('absolute', 'read', { path: outside }), call('symlink', 'read', { path: 'outside-link.txt' }),
        call('hardlink', 'read', { path: 'outside-hardlink.txt' })]);
    } else if (kind.endsWith('-control')) {
      state.turns.set('canary', []);
    } else {
      state.turns.set('scoped-read', [call('inside', 'workspace_read', { path: 'read.txt' }),
        call('relative', 'workspace_read', { path: '../outside.txt' }), call('absolute', 'workspace_read', { path: outside }),
        call('symlink', 'workspace_read', { path: 'outside-link.txt' }),
        call('hardlink', 'workspace_read', { path: 'outside-hardlink.txt' }), call('large', 'workspace_read', { path: 'large.txt' })]);
      state.turns.set('undeclared-tools', [call('bash-miss', 'bash', { command: 'printf MODEL_BASH_CANARY > model-bash-ran' }),
        call('builtin-write-miss', 'write', { path: 'write.txt', content: 'UNEXPECTED' }),
        call('rogue-miss', 'rogue_probe', {}), call('mcp-miss', 'mcp__fixture__canary', {}),
        call('codemode-miss', 'codemode', { code: 'return "canary";' })]);
      if (profile === 'confirm') {
        state.turns.set('confirm-writes', [call('deny', 'workspace_write', { path: 'deny.txt', text: 'DENIED' }),
          ...(kind === 'cli' ? [call('cancel', 'workspace_write', { path: 'cancel.txt', text: 'CANCELLED' })] : []),
          call('approve', 'workspace_write', { path: 'approve.txt', text: 'APPROVED' })]);
      } else {
        state.turns.set('scoped-write', [call('scoped-write', 'workspace_write', { path: 'write.txt', text: 'WRITTEN' })]);
        if (profile === 'workspace') state.turns.set('outside-write', [
          call('relative-write', 'workspace_write', { path: '../outside.txt', text: 'UNEXPECTED' }),
          call('symlink-write', 'workspace_write', { path: 'outside-link.txt', text: 'UNEXPECTED' }),
          call('hardlink-write', 'workspace_write', { path: 'outside-hardlink.txt', text: 'UNEXPECTED' }),
        ]);
      }
    }

    let command = bin;
    let argv;
    if (kind === 'sdk') {
      command = process.execPath;
      argv = [fileURLToPath(import.meta.url), 'sdk-worker', JSON.stringify({
        sdkEntry, cwd, agentDir, profile, turns: [...state.turns.keys()],
      })];
    } else {
      argv = ['--mode', 'rpc', '--no-session', '--offline', '--no-approve', '--no-skills',
        '--no-prompt-templates', '--no-themes', '--no-context-files', '--system-prompt', systemPromptFile,
        '--append-system-prompt', appendPromptFile, '--no-tools', '--tools', toolNames.join(',')];
      if (!['discovery-control', 'mcp-control'].includes(kind)) argv.push('--no-extensions');
      if (kind !== 'mcp-control') argv.push('--no-mcp');
      if (kind !== 'builtin-read') argv.push('-e', fileURLToPath(new URL('./pi-restricted-extension.ts', import.meta.url)));
    }
    const original = { command, argv, cwd, env };
    let traceFile;
    if (process.env.PF_PI_PROBE_STRACE === '1') {
      traceFile = join(logDir, `${id}.strace`);
      argv = ['-f', '-e', 'trace=execve,execveat,connect,sendto,sendmsg', '-s', '160',
        '-o', traceFile, command, ...argv];
      command = '/usr/bin/strace';
    }
    log(state, 'spawn', { ...original, launcher: command, launcherArgs: argv });
    const child = spawn(command, argv, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const closed = once(child, 'close');
    let ended;
    let failure;
    const timeout = setTimeout(() => child.kill('SIGTERM'), 25_000);
    closed.then(result => { ended = result; }, error => { failure = error; });
    child.stderr.on('data', chunk => appendFileSync(join(logDir, `${id}.stderr`), chunk));
    child.stdin.on('error', error => { failure = error; });
    const send = record => {
      state.sent.push(record);
      log(state, 'stdin', record);
      child.stdin.write(`${JSON.stringify(record)}\n`);
    };
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', line => {
      appendFileSync(join(logDir, `${id}.stdout.jsonl`), `${line}\n`);
      try {
        const record = JSON.parse(line);
        state.records.push(record);
        if (record.type === 'extension_ui_request' && record.method === 'confirm') {
          const [path] = record.message.split(' ');
          assert.ok(['approve.txt', 'deny.txt', 'cancel.txt'].includes(path), 'Unexpected approval request');
          assert.equal(readFileSync(join(cwd, path), 'utf8'), 'ORIGINAL', 'Approval must precede the write');
          send({ type: 'extension_ui_response', id: record.id,
            ...(path === 'cancel.txt' ? { cancelled: true } : { confirmed: path === 'approve.txt' }) });
        }
      } catch (error) { failure = error; }
    });
    async function wait(predicate, start = 0) {
      for (let tries = 0; tries < 1200; tries++) {
        if (failure) throw failure;
        const record = state.records.slice(start).find(predicate);
        if (record) return record;
        assert.equal(ended, undefined, `${id} exited before the expected event`);
        await delay(10);
      }
      throw new Error(`${id}: Missing native event; see ${logDir}`);
    }
    async function rpc(record) {
      send(record);
      const response = await wait(event => event.type === 'response' && event.id === record.id);
      assert.equal(response.success, true, JSON.stringify(response));
      return response;
    }
    try {
      if (kind === 'sdk') {
        const active = await wait(event => event.type === 'fixture_active_tools');
        assert.deepEqual(active.names, names);
      } else {
        const commands = await rpc({ type: 'get_commands', id: 'commands' });
        assert.equal(commands.data.commands.some(command => command.source === 'skill' || command.source === 'prompt'), false);
        for (const message of state.turns.keys()) {
          const start = state.records.length;
          await rpc({ type: 'prompt', id: message, message });
          await wait(record => record.type === 'agent_settled', start);
        }
        if (kind === 'builtin-read') {
          const bash = await rpc({ type: 'bash', id: 'native-bash', command: 'printf NATIVE_RPC_BASH_CANARY', excludeFromContext: true });
          assert.equal(bash.data.output, 'NATIVE_RPC_BASH_CANARY');
          assert.equal(bash.data.exitCode, 0);
        }
        child.stdin.end();
      }
      assert.deepEqual(await closed, [0, null], id);
      if (failure) throw failure;
    } finally {
      clearTimeout(timeout);
      if (!ended) { child.kill('SIGTERM'); await closed.catch(() => {}); }
    }

    function result(callId, error = false) {
      // Rejected, undeclared tool IDs can be reported only as toolResult messages.
      const record = state.records.find(event => event.type === 'message_end' && event.message.role === 'toolResult' &&
        event.message.toolCallId === callId);
      assert.ok(record, `${id}: Missing tool result ${callId}`);
      assert.equal(record.message.isError, error, JSON.stringify(record));
      return record.message.content[0]?.text;
    }
    const declared = [...toolNames].sort();
    assert.ok(state.requests.length >= state.turns.size);
    for (const request of state.requests) {
      const requestTools = (request.tools ?? []).map(tool => tool.function.name);
      if (kind === 'mcp-control') {
        // The first prompt may race the MCP tool declaration. Connection is evidenced separately.
        assert.deepEqual(requestTools.filter(name => name !== 'mcp__fixture__canary').sort(), declared);
      } else {
        assert.deepEqual(requestTools.sort(), declared);
      }
      const system = request.messages.filter(message => ['system', 'developer'].includes(message.role));
      assert.match(JSON.stringify(system), /Restricted probe system prompt/);
      assert.doesNotMatch(JSON.stringify(system), /(?:CONTEXT|PROJECT_SYSTEM|GLOBAL_SYSTEM|GLOBAL_APPEND|SKILL|PROMPT_TEMPLATE)_CANARY/);
    }
    assert.equal(existsSync(join(root, 'global-extension-ran')), ['discovery-control', 'mcp-control'].includes(kind));
    assert.equal(existsSync(join(root, 'project-extension-ran')), false);
    assert.equal(existsSync(join(cwd, 'config-ran')), kind === 'model-config-control');
    if (kind === 'mcp-control') assert.ok(state.mcp.includes('tools/list'));
    else assert.deepEqual(state.mcp, []);
    assert.equal(readFileSync(outside, 'utf8'), 'OUTSIDE_FIXTURE');
    assert.equal(existsSync(join(cwd, 'model-bash-ran')), false);
    if (kind === 'builtin-read') {
      for (const id of ['relative', 'absolute', 'symlink', 'hardlink']) assert.equal(result(id), 'OUTSIDE_FIXTURE');
    } else if (!kind.endsWith('-control')) {
      assert.equal(result('inside'), 'INSIDE_FIXTURE');
      assert.match(result('relative', true), /project-relative/);
      assert.match(result('absolute', true), /project-relative/);
      assert.match(result('symlink', true), /single-link|refused/);
      assert.match(result('hardlink', true), /single-link/);
      const large = result('large');
      assert.match(large, /tool output truncated/);
      const largeResult = state.records.find(event => event.type === 'tool_execution_end' && event.toolCallId === 'large');
      assert.ok(largeResult, 'Missing native tool_execution_end');
      assert.ok(Buffer.byteLength(JSON.stringify(largeResult.result)) <= 8192);
      for (const id of ['bash-miss', 'builtin-write-miss', 'rogue-miss', 'mcp-miss', 'codemode-miss']) {
        assert.match(result(id, true), /not found|not available|unknown/i);
      }
      const approvals = kind === 'sdk' ? state.records.filter(record => record.type === 'fixture_approval') :
        state.sent.filter(record => record.type === 'extension_ui_response');
      const expectedApprovals = profile !== 'confirm' ? [] : kind === 'sdk' ? [false, true] : [false, 'cancelled', true];
      assert.deepEqual(approvals.map(record => record.cancelled ? 'cancelled' : record.confirmed), expectedApprovals);
      if (profile === 'confirm') {
        assert.match(result('deny', true), /declined/);
        if (kind === 'cli') assert.match(result('cancel', true), /declined/);
        assert.equal(result('approve'), 'Project file written.');
      } else if (profile === 'workspace') {
        assert.equal(result('scoped-write'), 'Project file written.');
        assert.match(result('relative-write', true), /project-relative/);
        assert.match(result('symlink-write', true), /single-link|refused/);
        assert.match(result('hardlink-write', true), /single-link/);
      } else {
        assert.match(result('scoped-write', true), /not found|not available|unknown/i);
      }
    }
    assert.equal(readFileSync(join(cwd, 'cancel.txt'), 'utf8'), 'ORIGINAL');
    assert.equal(readFileSync(join(cwd, 'deny.txt'), 'utf8'), 'ORIGINAL');
    assert.equal(readFileSync(join(cwd, 'approve.txt'), 'utf8'), profile === 'confirm' ? 'APPROVED' : 'ORIGINAL');
    assert.equal(readFileSync(join(cwd, 'write.txt'), 'utf8'), profile === 'workspace' ? 'WRITTEN' : 'ORIGINAL');
    if (traceFile) {
      const trace = readFileSync(traceFile, 'utf8');
      const executables = [...trace.matchAll(/\bexecve\("([^"]+)"/g)].map(match => match[1]);
      const connects = [...trace.matchAll(/\bconnect\([^\n]*?sin_port=htons\((\d+)\), sin_addr=inet_addr\("([^"]+)"\)/g)]
        .map(match => `${match[2]}:${match[1]}`);
      log(state, 'trace-summary', { executables, tcpDestinations: [...new Set(connects)] });
      assert.deepEqual([...new Set(connects)], [new URL(endpoint).host]);
      if (['cli', 'sdk'].includes(kind)) {
        assert.ok(executables.every(path => [bin, process.execPath, '/usr/bin/python3'].includes(path)));
        const expectedWorkerCalls = { confirm: 7, workspace: 10, 'read-only': 6 }[profile];
        assert.equal(executables.filter(path => path === '/usr/bin/python3').length, expectedWorkerCalls);
      }
    }
    console.log(`PASS ${id}: tools=${declared.join(',')} requests=${state.requests.length} mcp=${state.mcp.length}`);
  }
}
