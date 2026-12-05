// carries: apps/workstation/service/host.ts, apps/workstation/service/station.ts, packages/shared/src/session-tools.ts
// carries: apps/workstation/service/adapters/pi.ts, apps/workstation/service/adapters/claude.ts, apps/workstation/service/adapters/claude-options.ts
// The composer's 「/」 palette (polyforge#286 dev.30 SLASHCMD): POST /api/agent/<id> {type: 'get_commands'}.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { pi } from '../adapters/pi.ts';
import { claude } from '../adapters/fixtures/claude-adapter.ts';
import type { Adapter, RuntimeInput } from '../adapters/types.ts';
import { readConfig } from '../config.ts';
import { createStation } from '../station.ts';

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
    await copyFile(new URL(`../adapters/fixtures/${name}.mjs`, import.meta.url), env[flag]);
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
  async function serve(adapters: Parameters<typeof createStation>[1] = { pi, claude }) {
    const station = createStation(config, adapters);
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
    const create = async (harness: 'pi' | 'claude') => {
      const { status, value } = await post('/api/agent/new', { type: 'ensure_session', cwd: workspace, harness });
      assert.equal(status, 200);
      return value.sessionId as string;
    };
    const command = (id: string, type: string, fields: Record<string, unknown> = {}) => post('/api/agent/' + id, { type, ...fields });
    return { post, create, command };
  }
  return { serve, log };
}

async function eventually<T>(read: () => Promise<T>, found: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 3000;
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
  // The page asks as 「/」 is typed and the message may follow before Pi is up: neither is refused as busy.
  const [listed, sent] = await Promise.all([station.command(id, 'get_commands'), station.command(id, 'prompt', { message: '/skill:polyforge 列出工单' })]);
  assert.deepEqual([listed.status, listed.value], [200, { commands: piCommands }]);
  assert.deepEqual([sent.status, sent.value], [200, { success: true }]);
  await eventually(() => station.command(id, 'get_harness_options'), reply => reply.value.locked === false);
  // While a turn runs the list is still read.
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
  assert.deepEqual(before.value.commands.map((row: { name: string }) => row.name), ['compact', 'review', 'deep-research', 'retired']);
  // Only the standalone initialize ran: no session process wrote the fixture's log.
  await assert.rejects(readFile(log, 'utf8'), { code: 'ENOENT' });
  assert.equal((await station.command(id, 'prompt', { message: 'hello' })).status, 200);
  await eventually(() => station.command(id, 'get_harness_options'), reply => reply.value.locked === false);
  assert.deepEqual((await station.command(id, 'get_commands')).value, { commands: [
    { name: 'compact', description: 'Clear conversation history but keep a summary in context', source: 'command' },
    { name: 'review', description: 'Review a pull request', source: 'command' },
    { name: 'deep-research', description: 'Deep research harness', source: 'skill' },
    { name: 'release-notes', source: 'command' },
  ] });
});

test('a session under a restricted permission profile offers none of the Harness\'s commands and starts nothing to say so', { timeout: 10_000 }, async t => {
  const { serve } = await fixture(t);
  const starts: RuntimeInput[] = [];
  let listed = 0;
  const restricted = (): Adapter => ({
    available: async () => true,
    permissionCapability: async () => ({ profiles: ['confirm', 'workspace', 'read-only'] }),
    commands: async () => { listed++; return [{ name: 'review', source: 'command' }]; },
    async start(input) {
      starts.push(input);
      return { prompt: async () => {}, abort: async () => {}, close() {}, permissionProfile: () => input.permissionProfile,
        commands: async () => { listed++; return [{ name: 'review', source: 'extension' }]; } };
    },
  });
  const station = await serve({ pi: restricted(), claude: restricted() });
  const reason = '受限权限档的会话不提供扩展命令与技能。';
  for (const [harness, profile, refused] of [['pi', 'workspace', true], ['pi', 'confirm', true], ['claude', 'read-only', true],
    ['claude', 'confirm', false]] as const) {
    const id = await station.create(harness);
    const set = await station.post(`/api/sessions/${id}/permissions`, { profile });
    assert.equal(set.status, 200, JSON.stringify(set.value));
    const { status, value } = await station.command(id, 'get_commands');
    assert.equal(status, 200);
    if (refused) assert.deepEqual(value, { commands: [], unavailable: reason }, `${harness} ${profile}`);
    else assert.deepEqual(value, { commands: [{ name: 'review', source: 'command' }] }, `${harness} ${profile}`);
  }
  // Only Claude's 按需确认, which runs natively, was asked; no runtime started for the question.
  assert.equal(listed, 1);
  assert.equal(starts.length, 0);
});
