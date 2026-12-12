// carries: apps/workstation/service/workflows.ts packages/session/src/adapters/pi.ts packages/session/src/store.ts apps/workstation/service/station.ts apps/client/src/shared/workstation.ts apps/client/src/shared/pi-web.ts apps/workstation/service/test/station-fake.ts
// The workflow-author session: Pi started with only the wf_* tools (adapters/pi.ts HostToolsLaunch, against a fake Pi),
// and its wiring in the station (POST /api/sessions, the session list, the draft's deletion).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Connection, EventPacket, Session } from '../../contract/src/wire/client/contract.ts';
import { PiWeb } from '../../../apps/client/src/shared/pi-web.ts';
import { Workstation } from '../../../apps/client/src/shared/workstation.ts';
import { createPiAdapter } from '../src/adapters/pi.ts';
import type { Adapter, HostToolsLaunch, RuntimeInput } from '../src/adapters/types.ts';
import { readConfig } from '../../../apps/workstation/service/config.ts';
import { createStation } from '../../../apps/workstation/service/station.ts';
import { authorBridge, authorTools } from '../../../apps/workstation/service/workflows.ts';
import { fakeStation, ok } from '../../../apps/workstation/service/test/station-fake.ts';

const authorExtension = fileURLToPath(new URL('../src/pi-extensions/workflow-author/index.ts', import.meta.url));

const fakePi = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
const flag = name => args[args.indexOf(name) + 1];
const mode = process.env.FAKE_PI_MODE ?? '';
appendFileSync(process.env.FAKE_PI_LOG, JSON.stringify({ args, cwd: process.cwd(), nonce: process.env.PF_WORKFLOW_AUTHOR_NONCE ?? null,
  password: process.env.PF_STATION_PASSWORD ?? null }) + '\\n');
const send = event => process.stdout.write(JSON.stringify(event) + '\\n');
const tools = flag('--tools').split(',');
if (mode !== 'silent') send({ type: 'extension_ui_request', id: 'hello', method: 'notify', message: JSON.stringify({
  polyforgeExtension: 'workflow-author', nonce: mode === 'wrong-nonce' ? 'other' : process.env.PF_WORKFLOW_AUTHOR_NONCE,
  tools: mode === 'extra-tool' ? [...tools, 'bash'] : tools }) });
const stateDir = flag('--session-dir');
const sessionId = flag('--session-id');
let buffer = '';
const waiting = new Map();
process.stdin.setEncoding('utf8').on('data', chunk => {
  const lines = (buffer + chunk).split('\\n');
  buffer = lines.pop();
  for (const line of lines) {
    const command = JSON.parse(line);
    const respond = data => send({ id: command.id, type: 'response', command: command.type, success: true, data });
    if (command.type === 'extension_ui_response') { waiting.get(command.id)?.(command); continue; }
    if (command.type === 'get_state') respond({ sessionId, sessionFile: join(stateDir, sessionId + '.jsonl'),
      model: { provider: 'fixture', id: 'author-model' }, thinkingLevel: 'off', isStreaming: false });
    else if (command.type === 'get_commands') respond({ commands: mode === 'commands' ? [{ name: 'skill:x' }] : [] });
    else if (command.type === 'get_available_thinking_levels') respond({ levels: ['off'] });
    else if (command.type === 'get_session_stats') respond({});
    else if (command.type === 'prompt') {
      respond({ disposition: 'started' });
      send({ type: 'agent_start' });
      send({ type: 'tool_execution_start', toolCallId: 'call-1', toolName: 'wf_list', args: {} });
      waiting.set('bridge-1', answer => {
        send({ type: 'tool_execution_end', toolCallId: 'call-1', toolName: 'wf_list', isError: false,
          result: { content: [{ type: 'text', text: answer.value }] } });
        send({ type: 'agent_settled', aborted: false });
      });
      send({ type: 'extension_ui_request', id: 'bridge-1', method: 'input', title: ${JSON.stringify(authorBridge)},
        placeholder: JSON.stringify({ tool: 'wf_list', args: { path: command.message } }) });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
`;

async function hostedFixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'pf-author-pi-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const binary = join(dir, 'pi.mjs');
  await writeFile(binary, fakePi, { mode: 0o700 });
  const log = join(dir, 'launches.jsonl');
  const saved = new Map(['FAKE_PI_LOG', 'FAKE_PI_MODE', 'PF_STATION_PASSWORD', 'POLYFORGE_DATA_DIR'].map(key => [key, process.env[key]]));
  process.env.FAKE_PI_LOG = log;
  process.env.PF_STATION_PASSWORD = 'station-fixture-secret';
  // pf's data dir is the fixture's: the session's NODE_COMPILE_CACHE lies under it.
  process.env.POLYFORGE_DATA_DIR = join(dir, 'pf data');
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const draftDir = join(dir, 'draft');
  const stateDir = join(dir, 'state');
  await mkdir(draftDir);
  await mkdir(stateDir);
  const calls: string[] = [];
  const hosted: HostToolsLaunch = { id: 'workflow-author', extension: join(dir, 'ext', 'index.ts'), tools: authorTools, cwd: draftDir,
    systemPrompt: join(dir, 'system.md'), env: { PF_WORKFLOW_AUTHOR_NONCE: 'nonce-fixture' }, nonce: 'nonce-fixture', bridge: authorBridge,
    call: async request => { calls.push(request); return JSON.stringify({ ok: true, text: 'answered by the host' }); } };
  const events: Record<string, unknown>[] = [];
  const exit = Promise.withResolvers<Error | undefined>();
  const input: RuntimeInput = { id: randomUUID(), cwd: join(dir, 'workspace'), stateDir, access: undefined, hosted, onEvent: event => events.push(event), onExit: exit.resolve };
  const launches = async () => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const adapter = createPiAdapter(() => binary, { launch: async () => { throw new Error('no Bundle extension self-check for a hosted session'); },
    startFailed: async () => false, status: async () => ({ state: 'enabled' }) });
  return { dir, adapter, input, hosted, calls, events, exit: exit.promise, launches };
}

test('a hosted-tools Pi loads only the launch extension and its tools, and the host answers its bridge dialogs', { timeout: 10_000 }, async t => {
  const f = await hostedFixture(t);
  const runtime = await f.adapter.start(f.input);
  const [launch] = await f.launches();
  assert.equal(launch.cwd, f.hosted.cwd);
  assert.equal(launch.nonce, 'nonce-fixture');
  assert.equal(launch.password, null);
  const args: string[] = launch.args;
  for (const flag of ['--no-skills', '--no-extensions', '--no-context-files', '--no-prompt-templates', '--no-themes', '--no-tools', '--offline', '--no-mcp']) {
    assert.ok(args.includes(flag), flag);
  }
  assert.equal(args[args.indexOf('--tools') + 1], authorTools.join(','));
  assert.equal(args.filter(arg => arg === '--tools').length, 1);
  assert.equal(args[args.indexOf('--system-prompt') + 1], f.hosted.systemPrompt);
  // No session rules (adapters/session-rules.ts): the draft session has no file tools.
  assert.equal(args.includes('--append-system-prompt'), false);
  assert.deepEqual(args.filter((_, index) => args[index - 1] === '-e'), [f.hosted.extension]);
  assert.equal(args[args.indexOf('--session-id') + 1], f.input.id);

  await runtime.prompt('steps');
  for (let index = 0; index < 100 && !f.events.some(event => event.type === 'prompt_done'); index++) await delay(10);
  assert.deepEqual(f.calls, [JSON.stringify({ tool: 'wf_list', args: { path: 'steps' } })]);
  // The bridge dialog is the host's: the page sees the tool call and its answer, never the dialog.
  assert.equal(f.events.some(event => event.type === 'extension_ui_request'), false);
  const end = f.events.find(event => event.type === 'tool_execution_end') as { result: { content: { text: string }[] } };
  assert.equal(end.result.content[0].text, JSON.stringify({ ok: true, text: 'answered by the host' }));
  await assert.rejects(runtime.prompt('/compact'), /Slash commands/);
  runtime.close();
  assert.equal(await f.exit, undefined);
});

for (const [mode, why] of [['extra-tool', 'a tool beyond the launch'], ['wrong-nonce', 'another nonce'], ['silent', 'no handshake'],
  ['commands', 'a command']] as const) {
  test(`a hosted-tools Pi whose start shows ${why} is refused`, { timeout: 10_000 }, async t => {
    const f = await hostedFixture(t);
    process.env.FAKE_PI_MODE = mode;
    await assert.rejects(f.adapter.start(f.input), /only tools and commands/);
  });
}

// ---- the station ----

const password = 'fixture only';
const origin = 'https://station.test';

/** The in-process station whose status names `builtin` as the built-in lane root (pf judges the drafts over it). */
function laneStation(root: string, builtin: string) {
  const station = fakeStation({ root: join(root, 'station') });
  station.route('GET', '/status', ok({ version: 'dev', daemon_id: 'fake-station', workflows_dir: builtin, queue: {}, jobs: [] }));
  return station;
}

async function station(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pf-author-station-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'work');
  const ws = join(workspace, 'project');
  const state = join(root, 'state');
  const builtin = join(root, 'release', 'workflows');
  await mkdir(ws, { recursive: true });
  await mkdir(state);
  await mkdir(join(builtin, 'develop', 'steps'), { recursive: true });
  await writeFile(join(builtin, 'develop', 'workflow.yaml'), 'contract: 1\nname: develop\ndescription: d\nsteps:\n  - id: work\n    budget: { wall_minutes: 30 }\n');
  await writeFile(join(builtin, 'develop', 'steps', 'work.md'), '---\nname: work\ndescription: the work\n---\nWork.\n');
  // The Bundle's pf path the station is configured with (nothing runs it).
  const pf = join(root, 'bin', 'pf');
  await writeFile(join(state, 'workspaces.json'), JSON.stringify({ version: 1,
    workspaces: [{ path: ws, name: 'project', addedAt: '2026-12-03T00:00:00.000Z' }] }), { mode: 0o600 });
  // src.ts sets the extension beside itself; the station takes it from the config.
  const config = { ...readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_STATE: state,
    PF_STATION_WORKSPACE: workspace, PF_STATION_PF: pf }), workflowAuthorExtension: authorExtension, pfCalls: laneStation(root, builtin).pf };
  const starts: RuntimeInput[] = [];
  const fake: Adapter = {
    available: async () => true,
    async start(input) {
      starts.push(input);
      // close() ends the runtime as a real one does (a session deleted with its history waits for that).
      return { async prompt() { input.onEvent({ type: 'agent_start' }); input.onEvent({ type: 'agent_settled' }); }, async abort() {}, close() { input.onExit(); } };
    },
  };
  const served = createStation(config, { pi: fake, claude: fake });
  served.server.listen(0, '127.0.0.1');
  t.after(() => served.close());
  await once(served.server, 'listening');
  const port = (served.server.address() as AddressInfo).port;
  let cookie = '';
  const call = (path: string, { method = 'GET', body }: { method?: string; body?: unknown } = {}) =>
    new Promise<{ status: number; body: any; cookie?: string }>((resolve, reject) => {
      const headers: Record<string, string> = { host: 'station.test', origin, ...(cookie ? { cookie } : {}) };
      if (body !== undefined) headers['content-type'] = 'application/json';
      const req = request({ host: '127.0.0.1', port, path, method, headers }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString();
          resolve({ status: res.statusCode!, body: text ? JSON.parse(text) : undefined, cookie: res.headers['set-cookie']?.[0]?.split(';')[0] });
        });
      });
      req.on('error', reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  const login = await call('/api/web-auth', { method: 'POST', body: { password } });
  assert.equal(login.status, 200);
  cookie = login.cookie!;
  return { ws, state, starts, call, port };
}

/** The shell's session bridge (client/src/shared/workstation.ts) on this station, as a page signs in to it. */
async function shell(t: TestContext, port: number) {
  const fetchImpl: typeof fetch = (url, options) => new Promise((resolve, reject) => {
    const headers = new Headers(options?.headers);
    headers.set('host', 'station.test');
    const req = request(String(url).replace(origin, `http://127.0.0.1:${port}`), { method: options?.method, headers: Object.fromEntries(headers),
      signal: options?.signal ?? undefined }, res => {
      const responseHeaders = new Headers();
      for (let i = 0; i < res.rawHeaders.length; i += 2) responseHeaders.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
      resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status: res.statusCode, headers: responseHeaders }));
    });
    req.on('error', reject);
    req.end(options?.body);
  });
  const packets: EventPacket[] = [];
  const workstation = new Workstation(address => new PiWeb(address, false, fetchImpl), packet => packets.push(packet));
  t.after(() => workstation.close());
  const connected = await workstation.call('connect', { address: origin, auth: 'cookie', password });
  assert.ok(connected.ok, JSON.stringify(connected));
  return { workstation, packets, key: (connected.value as Connection).key };
}

test('the shell\'s session bridge opens, reads, watches and prompts a draft\'s workflow-author session the list leaves out', { timeout: 20_000 }, async t => {
  const s = await station(t);
  const draft = await s.call('/api/workflow-drafts', { method: 'POST', body: { workspace: s.ws, name: 'notes', from: { source: 'blank' } } });
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  const draftId = draft.body.draft.id;
  const { workstation, packets, key } = await shell(t, s.port);

  // dev.28: the editor made the session with its own request and the bridge refused every action on it (owner 12-04).
  const made = await s.call('/api/sessions', { method: 'POST', body: { kind: 'workflow-author', draftId } });
  assert.deepEqual(await workstation.call('history', { key, id: made.body.sessionId }), { ok: false, error: '会话不在当前主机的列表中。' });

  // The bridge asks the host for the draft's session (the same one) and takes the host's answer as the session's row.
  const opened = await workstation.call('authorSession', { key, draftId });
  assert.ok(opened.ok, JSON.stringify(opened));
  const session = opened.value as Session;
  assert.deepEqual({ id: session.id, harness: session.harness, cwd: session.cwd, archived: session.archived },
    { id: made.body.sessionId, harness: 'pi', cwd: s.ws, archived: false });
  const listed = await workstation.call('list', { key });
  assert.ok(listed.ok);
  assert.deepEqual((listed.value as { sessions: Session[] }).sessions.map(row => row.id), [], 'the list still leaves it out');

  const history = await workstation.call('history', { key, id: session.id });
  assert.ok(history.ok, JSON.stringify(history));
  assert.deepEqual((history.value as { messages: unknown[] }).messages, []);
  assert.ok((await workstation.call('watch', { key, id: session.id, watch: 'author-watch' })).ok);
  for (let index = 0; index < 200 && !packets.some(packet => packet.watch === 'author-watch' && packet.event.type === 'connected'); index++) await delay(10);
  const sent = await workstation.call('send', { key, id: session.id, watch: 'author-watch', text: '加一个评审步骤' });
  assert.deepEqual(sent, { ok: true, value: undefined });
  for (let index = 0; index < 100 && !s.starts.length; index++) await delay(10);
  assert.equal(s.starts[0]?.id, session.id);
  assert.deepEqual(s.starts[0].hosted?.tools, authorTools);

  // Only a draft id, never a draft the host does not have.
  assert.deepEqual(await workstation.call('authorSession', { key, draftId: '../x' }), { ok: false, error: '草稿标识无效。' });
  const missing = await workstation.call('authorSession', { key, draftId: '0123456789abcdef' });
  assert.equal(missing.ok, false);
  assert.match(missing.ok ? '' : missing.error, /草稿不存在/);
});

test('POST /api/sessions makes a draft\'s one workflow-author session, left out of the session list and gone with its draft', { timeout: 20_000 }, async t => {
  const s = await station(t);
  const draft = await s.call('/api/workflow-drafts', { method: 'POST', body: { workspace: s.ws, name: 'notes', from: { source: 'blank' } } });
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  const draftId = draft.body.draft.id;
  const created = await s.call('/api/sessions', { method: 'POST', body: { kind: 'workflow-author', draftId } });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.created, true);
  assert.deepEqual({ ...created.body, sessionId: undefined }, { success: true, sessionId: undefined, harness: 'pi', cwd: s.ws,
    kind: 'workflow-author', draftId, created: true });
  const sessionId = created.body.sessionId;
  const again = await s.call('/api/sessions', { method: 'POST', body: { kind: 'workflow-author', draftId } });
  assert.deepEqual([again.body.sessionId, again.body.created], [sessionId, false]);
  // An ordinary session in the same workspace is listed; the author session is not.
  const ordinary = await s.call('/api/agent/new', { method: 'POST', body: { type: 'ensure_session', harness: 'pi', cwd: s.ws } });
  const list = await s.call('/api/sessions');
  assert.deepEqual(list.body.sessions.map((row: { id: string }) => row.id), [ordinary.body.sessionId]);
  assert.equal((await s.call(`/api/workflow-drafts/${draftId}`)).body.sessionId, sessionId);
  const meta = JSON.parse(await readFile(join(s.state, 'sessions', sessionId, 'meta.json'), 'utf8'));
  assert.deepEqual([meta.kind, meta.draftId, meta.harness, meta.access], ['workflow-author', draftId, 'pi', undefined]);

  // Its first prompt starts Pi through the author adapter: only the wf_* tools, no permission profile.
  assert.equal((await s.call(`/api/agent/${sessionId}`, { method: 'POST', body: { type: 'prompt', message: '加一个评审步骤' } })).status, 200);
  for (let index = 0; index < 100 && !s.starts.length; index++) await delay(10);
  const [start] = s.starts;
  assert.equal(start.id, sessionId);
  assert.equal(start.access, undefined);
  assert.deepEqual(start.hosted?.tools, authorTools);
  assert.equal(start.hosted?.cwd, join(s.state, 'workflows', 'drafts', draftId));
  assert.equal(start.hosted?.extension, authorExtension);
  assert.match(JSON.parse(await start.hosted!.call(JSON.stringify({ tool: 'wf_list', args: {} }))).text, /^草稿 notes · rev 1/);

  assert.equal((await s.call('/api/sessions', { method: 'POST', body: { kind: 'workflow-author' } })).status, 400);
  assert.equal((await s.call('/api/sessions', { method: 'POST', body: { kind: 'other', draftId } })).status, 400);
  assert.equal((await s.call('/api/sessions', { method: 'POST', body: { kind: 'workflow-author', draftId: '0123456789abcdef' } })).status, 404);

  for (let index = 0; index < 100; index++) {
    const removed = await s.call(`/api/workflow-drafts/${draftId}`, { method: 'DELETE' });
    if (removed.status === 200) {
      assert.deepEqual(removed.body.sessions, [sessionId]);
      break;
    }
    assert.equal(removed.body.code, 'session-busy');
    await delay(20);
  }
  assert.equal((await s.call(`/api/sessions/${sessionId}`)).status, 404);
});

test('deleting a workflow-author session the ordinary way removes its system prompt file too (b11)', { timeout: 20_000 }, async t => {
  const s = await station(t);
  const draft = await s.call('/api/workflow-drafts', { method: 'POST', body: { workspace: s.ws, name: 'notes', from: { source: 'blank' } } });
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  const created = await s.call('/api/sessions', { method: 'POST', body: { kind: 'workflow-author', draftId: draft.body.draft.id } });
  const sessionId = created.body.sessionId;
  assert.equal((await s.call(`/api/agent/${sessionId}`, { method: 'POST', body: { type: 'prompt', message: '加一个评审步骤' } })).status, 200);
  for (let index = 0; index < 100 && !s.starts.length; index++) await delay(10);
  const prompt = join(s.state, 'workflows', 'author', `${sessionId}.md`);
  assert.equal(s.starts[0]?.hosted?.systemPrompt, prompt);
  assert.match(await readFile(prompt, 'utf8'), /草稿/);
  let deleted;
  for (let index = 0; index < 100; index++) {
    deleted = await s.call(`/api/sessions/${sessionId}/delete`, { method: 'POST' });
    if (deleted.status !== 409) break;
    await delay(20);
  }
  assert.equal(deleted?.status, 200, JSON.stringify(deleted?.body));
  await assert.rejects(readFile(prompt, 'utf8'), { code: 'ENOENT' });
  // The draft stays: only its session went.
  assert.equal((await s.call(`/api/workflow-drafts/${draft.body.draft.id}`)).status, 200);
});

test('the settings snapshot no longer carries workflows and its validate route is gone', { timeout: 20_000 }, async t => {
  const s = await station(t);
  assert.equal((await s.call('/api/settings/workflows/validate', { method: 'POST', body: {} })).status, 404);
});

// ---- a real Pi (PF_STATION_PI_TEST_REAL=1, as the other native tests) ----

test('a real Pi runs the workflow-author session with exactly the wf_* tools, the skill in its prompt, and patches through the host', {
  skip: process.env.PF_STATION_PI_TEST_REAL !== '1', timeout: 60_000,
}, async t => {
  const { createServer } = await import('node:http');
  const { createWorkflows } = await import('../../../apps/workstation/service/workflows.ts');
  const root = await mkdtemp(join(tmpdir(), 'pf-author-native-'));
  const home = join(root, 'home');
  const agentDir = join(home, '.pi', 'agent');
  const ws = join(root, 'ws');
  const state = join(root, 'state');
  const builtin = join(root, 'release', 'workflows');
  await mkdir(join(agentDir, 'extensions'), { recursive: true });
  await mkdir(ws, { recursive: true });
  await mkdir(state);
  await mkdir(join(builtin, '_authoring'), { recursive: true });
  await writeFile(join(builtin, '_authoring', 'SKILL.md'), '---\nname: workflow-authoring\n---\nAUTHORING-SKILL-BODY\n');
  // pf refuses a lane set that holds no lane.
  await mkdir(join(builtin, 'develop', 'steps'), { recursive: true });
  await writeFile(join(builtin, 'develop', 'workflow.yaml'), 'contract: 1\nname: develop\ndescription: d\nsteps:\n  - id: work\n    budget: { wall_minutes: 30 }\n');
  await writeFile(join(builtin, 'develop', 'steps', 'work.md'), '---\nname: work\ndescription: the work\n---\nWork.\n');
  // The operator's own extension and context file must not reach the session.
  await writeFile(join(agentDir, 'extensions', 'operator.ts'), `export default function (pi) {
    pi.registerTool({ name: 'operator_tool', label: 'x', description: 'x', parameters: { type: 'object', properties: {} }, async execute() { return { content: [] }; } });
  }`);
  await writeFile(join(agentDir, 'AGENTS.md'), 'OPERATOR-CONTEXT\n');
  const requests: Record<string, any>[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push(body);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = (delta: Record<string, unknown>, finish: string | null = null) => res.write(`data: ${JSON.stringify({ id: 'f', object: 'chat.completion.chunk',
      created: 1, model: 'author-fixture', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    if (requests.length === 1) {
      chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call-patch', type: 'function', function: { name: 'wf_apply_patch',
        arguments: JSON.stringify({ base_rev: 1, note: 'readme', files: [{ path: 'README.md', op: 'replace', text: '# notes\n\nnative\n' }] }) } }] });
      chunk({}, 'tool_calls');
    } else {
      chunk({ role: 'assistant', content: '好了' });
      chunk({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'author-fixture',
    defaultThinkingLevel: 'off', retry: { enabled: false } }));
  // The operator's own models.json and credentials are what the session uses (no restricted copy of them).
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: { fixture: { baseUrl: `http://127.0.0.1:${port}/v1`,
    api: 'openai-completions', apiKey: 'fixture-key', models: [{ id: 'author-fixture' }] } } }));
  const savedHome = process.env.HOME;
  process.env.HOME = home;
  let runtime: Awaited<ReturnType<Adapter['start']>> | undefined;
  t.after(async () => {
    runtime?.close();
    process.env.HOME = savedHome;
    server.close();
    server.closeAllConnections();
    await delay(200);
    await rm(root, { recursive: true, force: true });
  });
  const sessionId = randomUUID();
  let draftId = '';
  const workflows = createWorkflows({ state, pf: laneStation(root, builtin).pf, extension: authorExtension, registered: () => [{ path: ws }], scope: (await import('../../../apps/workstation/service/test/data-routes.ts')).stubScope([], [ws]).scope, broadcast: () => {},
    sessions: { of: () => [sessionId], draftOf: () => draftId, busy: () => false, drop: () => {} } });
  const { serveRoute } = await import('../../../apps/workstation/service/test/data-routes.ts');
  const served = await serveRoute(t, workflows.handle);
  const created = await served.raw('/api/workflow-drafts', { method: 'POST', body: { workspace: ws, name: 'notes', from: { source: 'blank' } } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  draftId = created.body.draft.id;
  const stateDir = join(root, 'session-runtime');
  await mkdir(stateDir);
  const events: Record<string, unknown>[] = [];
  runtime = await workflows.adapter(createPiAdapter(() => process.env.PF_STATION_PI || 'pi')).start({ id: sessionId, cwd: ws, stateDir, access: undefined,
    onEvent: event => events.push(event), onExit: () => {} });
  await runtime.prompt('把 README 改一下');
  for (let index = 0; index < 500 && !events.some(event => event.type === 'prompt_done'); index++) await delay(20);
  assert.ok(events.some(event => event.type === 'prompt_done'), JSON.stringify(events.map(event => event.type)));
  assert.deepEqual(requests[0].tools.map((tool: { function: { name: string } }) => tool.function.name).sort(), [...authorTools].sort());
  const system = JSON.stringify(requests[0].messages.filter((message: { role: string }) => message.role === 'system' || message.role === 'developer'));
  assert.match(system, /AUTHORING-SKILL-BODY/);
  assert.doesNotMatch(JSON.stringify(requests[0]), /OPERATOR-CONTEXT/);
  const toolResult = JSON.stringify(requests[1].messages.find((message: { role: string }) => message.role === 'tool'));
  assert.match(toolResult, /rev 1 → 2 ✓/);
  const view = await served.raw(`/api/workflow-drafts/${draftId}`);
  assert.deepEqual([view.body.draft.head, view.body.rev.author], [2, 'ai']);
  assert.equal(view.body.rev.files.find((file: { path: string }) => file.path === 'README.md').text, '# notes\n\nnative\n');
  assert.equal(events.some(event => event.type === 'extension_ui_request'), false);
});
