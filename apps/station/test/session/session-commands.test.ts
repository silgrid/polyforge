// carries: packages/session/src/host*.ts, apps/station/src/faces/sessions.ts, packages/contract/src/session-tools.ts, packages/session/src/adapters/fixtures/pi.mjs
// carries: packages/session/src/adapters/pi.ts, packages/session/src/adapters/claude.ts, packages/session/src/adapters/claude-options.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createPiAdapter, piMcpServers } from '@polyforge/session/host';
import type { Adapter, RuntimeInput } from '@polyforge/session/host';
import { readConfig } from '@polyforge/settings/host';
import { createStation } from '../../src/station.ts';
import { pi, claude, presets } from './adapters.ts';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'station-session-commands-'));
  const workspace = join(root, 'workspace');
  const log = join(root, 'claude.jsonl');
  await mkdir(workspace);
  const env = {
    PF_STATION_PI: join(root, 'pi'), PF_STATION_CLAUDE: join(root, 'claude'),
    HOME: join(root, 'home'), PF_STATION_CLAUDE_FIXTURE_LOG: log,
  };
  for (const [flag, name] of [['PF_STATION_PI', 'pi'], ['PF_STATION_CLAUDE', 'claude']] as const) {
    await copyFile(new URL(`../../../../packages/session/src/adapters/fixtures/${name}.mjs`, import.meta.url), env[flag]);
    await chmod(env[flag], 0o700);
  }
  const previous = new Map(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(async () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const config = readConfig({ PF_STATION_PASSWORD: 'fixture only', PF_STATION_ORIGIN: 'https://station.test',
    PF_STATION_STATE: join(root, 'state'), PF_STATION_WORKSPACE: workspace });
  async function serve(adapters: Parameters<typeof createStation>[0]['adapters'] = { pi, claude }) {
    const station = createStation({ config, adapters });
    t.after(() => station.close());
    station.server.listen(0, '127.0.0.1');
    await once(station.server, 'listening');
    const port = (station.server.address() as AddressInfo).port;
    let cookie: string | undefined;
    const post = (path: string, body: unknown) => new Promise<{ status: number; value: Record<string, any> }>((resolve, reject) => {
      const payload = JSON.stringify(body);
      const headers = { host: 'station.test', origin: 'https://station.test', 'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload), ...(cookie ? { cookie } : {}) };
      const incoming = request({ hostname: '127.0.0.1', port, path, method: 'POST', headers }, response => {
        cookie = response.headers['set-cookie']?.[0].split(';')[0] ?? cookie;
        let text = '';
        response.setEncoding('utf8').on('data', chunk => { text += chunk; });
        response.on('error', reject);
        response.on('end', () => {
          try { resolve({ status: response.statusCode!, value: JSON.parse(text) }); } catch (error) { reject(error); }
        });
      });
      incoming.on('error', reject);
      incoming.end(payload);
    });
    const login = await post('/api/web-auth', { password: 'fixture only' });
    assert.equal(login.status, 200, JSON.stringify(login.value));
    const create = async (harness: 'pi' | 'claude' | 'antigravity') => {
      const { status, value } = await post('/api/agent/new', { type: 'ensure_session', cwd: workspace, harness });
      assert.equal(status, 200);
      return value.sessionId as string;
    };
    const command = (id: string, type: string, fields: Record<string, unknown> = {}) => post('/api/agent/' + id, { type, ...fields });
    const userRows = (id: string) => new Promise<string[]>((resolve, reject) => {
      const headers = { host: 'station.test', ...(cookie ? { cookie } : {}) };
      request({ hostname: '127.0.0.1', port, path: `/api/sessions/${id}?tail=50`, headers }, response => {
        let text = '';
        response.setEncoding('utf8').on('data', chunk => { text += chunk; });
        response.on('end', () => {
          const { context } = JSON.parse(text);
          resolve(context.entryIds.filter((_: string, index: number) => context.messages[index].role === 'user'));
        });
      }).on('error', reject).end();
    });
    return { post, create, command, userRows, sessions: station.services.sessions };
  }
  return { serve, log, home: env.HOME, workspace };
}

async function eventually<T>(read: () => Promise<T>, found: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 20_000;
  do {
    const value = await read();
    if (found(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 15));
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for fixture state');
}

const piCommands = [
  { name: 'review', description: 'Review the working tree', source: 'extension' },
  { name: 'skill:polyforge', description: '把自然语言路由到 pf 动词', source: 'skill' },
];

test('a Pi session answers get_commands from its own Pi, started for it; a message sent meanwhile waits for that start', { timeout: 15_000 }, async t => {
  const { serve } = await fixture(t);
  const station = await serve();
  const id = await station.create('pi');
  const [listed, sent] = await Promise.all([station.command(id, 'get_commands'), station.command(id, 'prompt', { message: '/skill:polyforge 列出工单' })]);
  assert.deepEqual([listed.status, listed.value], [200, { commands: piCommands }]);
  assert.deepEqual([sent.status, sent.value], [200, { success: true }]);
  await eventually(() => station.command(id, 'get_harness_options'), reply => reply.value.locked === false);
  assert.equal((await station.command(id, 'prompt', { message: 'browser-queue' })).status, 200);
  assert.deepEqual((await station.command(id, 'get_commands')).value, { commands: piCommands });
  assert.equal((await station.command(id, 'abort')).status, 200);
  assert.equal((await station.command(id, 'get_commands', { extra: 1 })).status, 400);
});

test('a Claude session answers get_commands without starting it, then by the names its init frame listed', { timeout: 15_000 }, async t => {
  const { serve, log } = await fixture(t);
  const station = await serve();
  const id = await station.create('claude');
  const before = await station.command(id, 'get_commands');
  assert.equal(before.status, 200);
  assert.deepEqual(before.value.commands.map((row: { name: string }) => row.name), ['review', 'deep-research', 'retired', 'doctor']);
  await assert.rejects(readFile(log, 'utf8'), { code: 'ENOENT' });
  assert.equal((await station.command(id, 'prompt', { message: 'hello' })).status, 200);
  await eventually(() => station.command(id, 'get_harness_options'), reply => reply.value.locked === false);
  assert.deepEqual((await station.command(id, 'get_commands')).value, { commands: [
    { name: 'review', description: 'Review a pull request', source: 'command' },
    { name: 'deep-research', description: 'Deep research harness', source: 'skill' },
    { name: 'release-notes', source: 'command' },
  ] });
});

test('every authorization point lists the Harness\'s commands natively without starting a runtime', { timeout: 10_000 }, async t => {
  const { serve } = await fixture(t);
  const starts: RuntimeInput[] = [];
  let listed = 0;
  const adapter = (): Adapter => ({
    available: async () => true,
    accessCapability: async () => ({ refusal: () => undefined }),
    commands: async () => { listed++; return [{ name: 'review', source: 'command' }]; },
    async start(input) {
      starts.push(input);
      return { prompt: async () => {}, abort: async () => {}, close() {}, access: () => input.access,
        commands: async () => { listed++; return [{ name: 'review', source: 'extension' }]; } };
    },
  });
  const station = await serve({ pi: adapter(), claude: adapter() });
  for (const [harness, access] of [['claude', presets.ask], ['claude', presets.guard], ['pi', presets.ask], ['pi', presets.guard]] as const) {
    const id = await station.create(harness);
    const set = await station.post(`/api/sessions/${id}/permissions`, { access });
    assert.equal(set.status, 200, JSON.stringify(set.value));
    const { status, value } = await station.command(id, 'get_commands');
    assert.equal(status, 200);
    assert.deepEqual(value, { commands: [{ name: 'review', source: 'command' }] }, `${harness} ${JSON.stringify(access)}`);
  }
  assert.equal(listed, 4);
  assert.equal(starts.length, 0);
});

test('a steer during a Pi compaction is refused with its reason, and a stop ends the compaction', { timeout: 15_000 }, async t => {
  const { serve, log } = await fixture(t);
  const compactions = `${log}.pi`;
  const previous = process.env.PF_STATION_PI_FIXTURE_ARGS;
  process.env.PF_STATION_PI_FIXTURE_ARGS = compactions;
  t.after(() => {
    if (previous === undefined) delete process.env.PF_STATION_PI_FIXTURE_ARGS;
    else process.env.PF_STATION_PI_FIXTURE_ARGS = previous;
  });
  const station = await serve();
  const id = await station.create('pi');
  assert.equal((await station.command(id, 'prompt', { message: '/compact hold' })).status, 200);
  await eventually(() => readFile(compactions, 'utf8').catch(() => ''), text => text.includes('"compact":"hold"'));
  const steer = await station.command(id, 'prompt', { message: '压缩时插话', streamingBehavior: 'steer' });
  assert.deepEqual([steer.status, steer.value], [409, { error: 'Pi is compacting the context; send once it ends.', accepted: false, reason: 'pi-compacting' }]);
  assert.equal((await station.command(id, 'abort')).status, 200);
  await eventually(() => station.command(id, 'get_harness_options'), reply => reply.value.locked === false);
});

test('a Claude command list that could not be read answers 502 and is read again on the next ask', { timeout: 10_000 }, async t => {
  const { serve } = await fixture(t);
  let reads = 0;
  const flaky = (): Adapter => ({
    available: async () => true,
    commands: async () => ++reads === 1 ? null : [{ name: 'review', source: 'command' }],
    start: async () => { throw new Error('not started in this test'); },
  });
  const station = await serve({ pi: flaky(), claude: flaky() });
  const id = await station.create('claude');
  const failed = await station.command(id, 'get_commands');
  assert.equal(failed.status, 502);
  assert.equal(failed.value.error, '未能读取 Claude 的命令列表。');
  assert.equal(failed.value.unavailable, undefined);
  assert.deepEqual((await station.command(id, 'get_commands')).value, { commands: [{ name: 'review', source: 'command' }] });
  assert.deepEqual((await station.command(id, 'get_commands')).value, { commands: [{ name: 'review', source: 'command' }] });
  assert.equal(reads, 2);
});

test('从此处编辑 of an idle Claude session goes, just after a turn and after the 「/」 palette too; background work refuses it with why', { timeout: 15_000 }, async t => {
  const { serve } = await fixture(t);
  const station = await serve();
  const id = await station.create('claude');
  const idle = () => eventually(() => station.command(id, 'get_harness_options'), reply => reply.value.locked === false);
  const lastPrompt = async () => (await station.userRows(id)).at(-1)!;
  for (const message of ['hello', 'second']) {
    assert.equal((await station.command(id, 'prompt', { message })).status, 200);
    await idle();
  }
  for (const [message, before] of [['刚结束时编辑', async () => {}], ['空闲时编辑', idle],
    ['读过命令后编辑', async () => assert.equal((await station.command(id, 'get_commands')).status, 200)]] as const) {
    await before();
    const edited = await station.command(id, 'prompt', { message, editOf: await lastPrompt() });
    assert.deepEqual([edited.status, edited.value], [200, { success: true }], message);
    await idle();
  }
  assert.equal((await station.command(id, 'prompt', { message: 'permission-background' })).status, 200);
  await idle();
  const refused = await station.command(id, 'prompt', { message: '后台任务时编辑', editOf: await lastPrompt() });
  assert.deepEqual([refused.status, refused.value], [409, { error: '后台任务还在运行，从此处编辑会结束它们：等它们结束或先停止，再编辑。',
    accepted: false, reason: 'background-work' }]);
});

test('Antigravity refuses fork and edit before stopping the runtime; a busy steer names its after-turn reason', { timeout: 15_000 }, async t => {
  const { serve } = await fixture(t);
  let closes = 0;
  let releaseHold: (() => void) | undefined;
  const agy = (): Adapter => ({
    available: async () => true,
    async start(input) {
      return {
        async prompt(text) {
          input.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
          if (text === 'hold') await new Promise<void>(resolve => { releaseHold = resolve; });
          input.onEvent({ type: 'prompt_done' });
        },
        async abort() { releaseHold?.(); },
        close() { closes++; },
      };
    },
  });
  const station = await serve({ pi, claude, antigravity: agy() });
  const id = await station.create('antigravity');
  assert.equal((await station.command(id, 'prompt', { message: 'hello' })).status, 200);
  await eventually(() => station.command(id, 'get_harness_options'), reply => reply.value.locked === false);
  const before = closes;
  const fork = await station.command(id, 'fork', { entryId: 'entry-0' });
  assert.deepEqual([fork.status, fork.value], [400, { error: 'Antigravity does not support fork.', accepted: false }]);
  const edit = await station.command(id, 'prompt', { message: '改', editOf: 'entry-0' });
  assert.deepEqual([edit.status, edit.value], [400, { error: 'Antigravity does not support message edit.', accepted: false }]);
  assert.equal(closes, before);
  assert.equal((await station.command(id, 'prompt', { message: 'hold' })).status, 200);
  await eventually(() => station.command(id, 'get_harness_options'), reply => reply.value.locked === true);
  const steer = await station.command(id, 'prompt', { message: '插话', streamingBehavior: 'steer' });
  assert.deepEqual([steer.status, steer.value], [409, { error: 'The session cannot accept a message during this turn.',
    accepted: false, reason: 'steer-unsupported' }]);
  releaseHold?.();
  await eventually(() => station.command(id, 'get_harness_options'), reply => reply.value.locked === false);
});

const reloadNotes = (messages: unknown[]) => (messages as { source?: string; content?: { text: string }[] }[])
  .flatMap(row => row.source === 'account' ? [row.content![0]!.text] : []);

test('reload gives a Pi session the MCP added since it started', { timeout: 15_000 }, async t => {
  const { serve, log, home } = await fixture(t);
  const launches = `${log}.pi`;
  process.env.PF_STATION_PI_FIXTURE_ARGS = launches;
  t.after(() => { delete process.env.PF_STATION_PI_FIXTURE_ARGS; });
  const withMcp = createPiAdapter(undefined, undefined, undefined, undefined, undefined, () => Object.keys(piMcpServers()).length > 0);
  const station = await serve({ pi: withMcp, claude });
  const id = await station.create('pi');
  assert.equal((await station.command(id, 'resume')).status, 200);
  await mkdir(join(home, '.pi', 'agent'), { recursive: true });
  await writeFile(join(home, '.pi', 'agent', 'mcp.json'), JSON.stringify({ mcpServers: { docs: { command: 'docs' } } }));
  const reloaded = await station.command(id, 'reload');
  assert.deepEqual([reloaded.status, reloaded.value], [200, { success: true }]);
  const [before, after] = (await readFile(launches, 'utf8')).trim().split('\n').map(line => JSON.parse(line).args as string[])
    .filter(args => !args.includes('--no-session'));
  const tools = (args: string[]) => args[args.indexOf('--tools') + 1]!.split(',');
  assert.deepEqual([before!, after!].map(args => [args.includes('--no-mcp'), tools(args).includes('codemode')]), [[true, false], [false, true]]);
  assert.deepEqual(reloadNotes(station.sessions.store.history(id, 50).messages), ['已重新加载插件和 MCP。连没连上，看「设置 › Harness › MCP」。']);
});

test('reload is refused for Antigravity, butler and workflow sessions, and goes for a Claude one', { timeout: 15_000 }, async t => {
  const { serve, workspace } = await fixture(t);
  let starts = 0;
  const fake = (): Adapter => ({ available: async () => true, async start({ onExit }) {
    starts++;
    return { async prompt() {}, async abort() {}, close() { onExit(); } };
  } });
  const station = await serve({ pi: fake(), claude, antigravity: fake() });
  const ordinary = await station.create('claude');
  assert.deepEqual((await station.command(ordinary, 'reload')).value, { success: true });
  const notes = async () => reloadNotes(station.sessions.store.history(ordinary, 50).messages);
  assert.deepEqual(await eventually(notes, found => found.length > 0), ['已重新加载插件和 MCP，没有连着的 MCP。']);
  const butler = await station.sessions.start({ kind: 'user' }, { harness: 'pi', cwd: workspace,
    butler: { cell: 'demo', project: 'fixture', wi: 'wi_1', generation: 1 }, profile: { kind: 'interactive', env: { PF_BUTLER_TOKEN: 'fixture' } } });
  const workflow = station.sessions.store.create('pi', workspace, undefined, { kind: 'workflow', workflow: { id: 'wf_0123456789abcdef' } });
  for (const id of [await station.create('antigravity'), butler.id, workflow.id]) {
    const refused = await station.command(id, 'reload');
    assert.deepEqual([refused.status, refused.value], [400, { error: '此会话不能重新加载插件和 MCP。', accepted: false }]);
  }
  assert.equal(starts, 1);
});
