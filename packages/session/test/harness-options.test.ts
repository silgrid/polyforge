// carries: packages/contract/src/harness-options.ts, packages/session/src/host.ts, apps/workstation/service/station.ts
// carries: packages/session/src/store.ts, apps/workstation/service/settings-service.ts, packages/session/src/adapters/*.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { pi } from '../src/adapters/pi.ts';
import { claude } from '../src/adapters/fixtures/claude-adapter.ts';
import { readConfig } from '../../../apps/workstation/service/config.ts';
import { createStation } from '../../../apps/workstation/service/station.ts';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'station-harness-options-'));
  const workspace = join(root, 'workspace');
  const log = join(root, 'claude.jsonl');
  await mkdir(workspace);
  const env = {
    PF_STATION_PI: join(root, 'pi'), PF_STATION_CLAUDE: join(root, 'claude'),
    HOME: join(root, 'home'), PF_STATION_CLAUDE_FIXTURE_LOG: log,
  };
  // Keep every subprocess inside the deterministic fixture, including discovery.
  for (const [flag, name] of [['PF_STATION_PI', 'pi'], ['PF_STATION_CLAUDE', 'claude']] as const) {
    await copyFile(new URL(`../src/adapters/fixtures/${name}.mjs`, import.meta.url), env[flag]);
    await chmod(env[flag], 0o700);
  }
  const previous = new Map(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(async () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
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
    const options = async (id: string, catalog = false) => {
      const result = await command(id, 'get_harness_options', { catalog });
      assert.equal(result.status, 200);
      return result.value;
    };
    const configure = (id: string, change: unknown) => command(id, 'set_harness_options', { change });
    return { post, create, command, options, configure, close: station.close };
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

test('Pi saves provider-qualified picks before the runtime starts, then reports the actual clamped level', async t => {
  const { serve } = await fixture(t);
  const station = await serve();
  const id = await station.create('pi');
  const first = await station.options(id, true);
  assert.equal(first.catalog.models.filter((row: { id: string }) => row.id === 'pi-standard').length, 2);
  assert.deepEqual(first.runtime, {});
  assert.equal((await station.configure(id, { model: { id: 'pi-standard', provider: 'unlisted' } })).status, 409);
  const model = { id: 'pi-standard', provider: 'fixture' };
  assert.equal((await station.configure(id, { model })).status, 200);
  assert.deepEqual((await station.configure(id, { effort: 'xhigh' })).value, { requested: { model, effort: 'xhigh' }, runtime: {}, locked: false });
  assert.equal((await station.command(id, 'prompt', { message: 'browser-queue' })).status, 200);
  const running = await eventually(() => station.options(id), value => value.runtime.effort === 'high');
  assert.deepEqual(running.requested, { model, effort: 'xhigh' });
  assert.deepEqual(running.runtime.model, model);
  assert.equal(running.locked, true);
  assert.equal((await station.configure(id, { effort: 'low' })).status, 409);
  assert.equal((await station.command(id, 'abort')).status, 200);
  await eventually(() => station.options(id), value => !value.locked);
  const newModel = { id: 'pi-fast', provider: 'fixture' };
  const switched = await station.configure(id, { model: newModel });
  assert.equal(switched.status, 200);
  assert.deepEqual(switched.value.requested, { model: newModel });
  assert.equal(switched.value.runtime.effort, 'off');
  assert.deepEqual(switched.value.runtime.efforts, ['off']);
  assert.equal((await station.configure(id, { effort: 'high' })).status, 409);
});

test('Claude uses launch flags, reports the resolved model, and waits for a live Effort acknowledgement', async t => {
  const { serve, log } = await fixture(t);
  const station = await serve();
  const id = await station.create('claude');
  const first = await station.options(id, true);
  assert.deepEqual(first.catalog.models.map((row: { id: string }) => row.id), ['opus', 'sonnet', 'haiku']);
  assert.deepEqual(first.runtime, {});
  assert.equal((await station.configure(id, { model: { id: 'opus' } })).status, 200);
  assert.equal((await station.configure(id, { effort: 'max' })).status, 200);
  await assert.rejects(readFile(log, 'utf8'), { code: 'ENOENT' });
  assert.equal((await station.command(id, 'prompt', { message: 'first' })).status, 200);
  const settled = await eventually(() => station.options(id), value => !value.locked && value.runtime.model?.id === 'fixture-opus');
  assert.deepEqual(settled.requested, { model: { id: 'opus' }, effort: 'max' });
  assert.deepEqual(settled.runtime, { model: { id: 'fixture-opus' } });
  const modelChange = await station.configure(id, { model: { id: 'sonnet' } });
  assert.equal(modelChange.status, 200);
  assert.deepEqual(modelChange.value.requested, { model: { id: 'sonnet' } });
  assert.deepEqual(modelChange.value.runtime, { model: { id: 'fixture-sonnet' } });
  const effortChange = await station.configure(id, { effort: 'high' });
  assert.equal(effortChange.status, 200);
  assert.equal(effortChange.value.runtime.effort, 'high');
  const entries = (await readFile(log, 'utf8')).trim().split('\n').map(row => JSON.parse(row));
  assert.deepEqual(entries[0].args.slice(7, 11), ['--model', 'opus', '--effort', 'max']);
  assert.deepEqual(entries.slice(-2).map(entry => entry.frame.request), [
    { subtype: 'set_model', model: 'sonnet' }, { subtype: 'apply_flag_settings', settings: { effortLevel: 'high' } },
  ]);
  await station.close();
  const revived = await serve();
  assert.deepEqual(await revived.options(id), { requested: { model: { id: 'sonnet' }, effort: 'high' }, runtime: {}, locked: false });
  assert.equal((await revived.command(id, 'prompt', { message: 'recall' })).status, 200);
  await eventually(() => revived.options(id), value => !value.locked && value.runtime.model?.id === 'fixture-sonnet');
  const resumed = (await readFile(log, 'utf8')).trim().split('\n').map(row => JSON.parse(row)).filter(row => row.kind === 'launch');
  assert.deepEqual(resumed[1].args.slice(7, 11), ['--model', 'sonnet', '--effort', 'high']);
  assert.deepEqual(resumed[1].args.slice(-2), ['--resume', id]);
});

test('a Pi session names a managed connection\'s models by the connection, not by its internal provider key', async t => {
  const { serve } = await fixture(t);
  let managed: { id: string; provider: string; name: string } | undefined;
  const station = await serve({ pi: { ...pi, async catalog(cwd) {
    const catalog = await pi.catalog?.(cwd);
    return catalog && managed ? { ...catalog, models: [...catalog.models, managed] } : catalog ?? null;
  } }, claude });
  const added = await station.post('/api/settings/connections', { action: 'add', harness: 'pi', name: '团队网关', protocol: 'openai-completions',
    address: 'https://fixture.example', models: [{ id: 'team-chat' }], apiKey: 'fixture-managed-key' });
  assert.equal(added.status, 200, JSON.stringify(added.value));
  const [connection] = added.value.connections;
  assert.match(connection.id, /^polyforge-[0-9a-f-]{36}$/);
  managed = { id: 'team-chat', provider: connection.id, name: 'Team Chat' };
  const { catalog } = await station.options(await station.create('pi'), true);
  assert.deepEqual(catalog.models.find((row: { provider?: string }) => row.provider === connection.id), { ...managed, providerName: '团队网关' });
  // Pi's own providers read as they are.
  assert.equal(catalog.models.find((row: { provider?: string }) => row.provider === 'fixture').providerName, undefined);
  assert.doesNotMatch(JSON.stringify(catalog), /fixture-managed-key/);
});
