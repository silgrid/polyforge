import assert from 'node:assert/strict';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createClaudeAdapter } from '../../../apps/workstation/service/adapters/claude.ts';
import { pi } from '../../../apps/workstation/service/adapters/pi.ts';
import { readConfig } from '../src/config.ts';
import { createHarnessEnv, piVariables } from '../src/harness-env.ts';
import { HttpError } from '../../../apps/workstation/service/http.ts';
import { createStation } from '../../../apps/workstation/service/station.ts';

// Values a read must never carry: a gateway token and two of the owner's own.
const token = 'synthetic-gateway-token-326';
const ownValue = 'synthetic-own-value-326';
const secretValue = 'synthetic-secret-value-326';
const status = (expected: number) => (error: unknown) => error instanceof HttpError && error.status === expected &&
  ![token, ownValue, secretValue].some(value => error.message.includes(value));
const blind = (value: unknown) => assert.doesNotMatch(JSON.stringify(value), /synthetic-(?:gateway-token|own-value|secret-value)-326/);

/** A station HOME and state of its own: Claude's settings.json is `<home>/.claude/settings.json`. */
async function isolated(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pf-harness-env-'));
  const home = join(root, 'home');
  const state = join(root, 'state');
  const workspace = join(root, 'workspace');
  const old = process.env.HOME;
  process.env.HOME = home;
  t.after(async () => {
    if (old === undefined) delete process.env.HOME;
    else process.env.HOME = old;
    await rm(root, { recursive: true, force: true });
  });
  await Promise.all([state, workspace].map(path => mkdir(path, { recursive: true, mode: 0o700 })));
  const claudeDir = join(home, '.claude');
  return { root, home, state, workspace, claudeDir, settings: join(claudeDir, 'settings.json'), piFile: join(state, 'harness-env.json') };
}

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const parse = async (path: string) => JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;

test('Claude: a set or delete changes its one env entry and keeps every other key, entry and the symlink', { timeout: 30_000 }, async t => {
  const fx = await isolated(t);
  await mkdir(fx.claudeDir, { recursive: true, mode: 0o700 });
  const original = {
    model: 'opus', permissions: { allow: ['Bash(ls)'] },
    env: { OWN_SECRET: ownValue, ANTHROPIC_BASE_URL: 'https://gateway.example.invalid', ANTHROPIC_AUTH_TOKEN: token },
    polyforgeConnection: { name: '网关', address: 'https://gateway.example.invalid' },
  };
  // The owner keeps the file in a dotfiles directory: writes go through the link, which stays.
  const target = join(fx.root, 'dotfiles-settings.json');
  await writeFile(target, json(original), { mode: 0o600 });
  await symlink(target, fx.settings);
  const service = createHarnessEnv({ state: fx.state });

  const first = service.read();
  blind(first);
  assert.deepEqual(first.claude.rows, [
    { name: 'OWN_SECRET' }, { name: 'ANTHROPIC_BASE_URL', managed: 'gateway' }, { name: 'ANTHROPIC_AUTH_TOKEN', managed: 'gateway' }]);
  assert.equal(first.claude.error, undefined);
  assert.deepEqual(first.pi, { version: 'missing', rows: [] });

  const set = service.write({ action: 'set', harness: 'claude', name: 'CLAUDE_CODE_AUTO_MODE_SERVER', value: '0', version: first.claude.version });
  blind(set);
  assert.ok('claude' in set);
  assert.deepEqual(set.claude.rows.map(row => row.name), ['OWN_SECRET', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_AUTO_MODE_SERVER']);
  assert.deepEqual(await parse(target), { ...original, env: { ...original.env, CLAUDE_CODE_AUTO_MODE_SERVER: '0' } });
  assert.ok((await lstat(fx.settings)).isSymbolicLink());
  assert.equal((await stat(target)).mode & 0o777, 0o600);

  // A hand-written entry is the owner's to change here too (owner 12-06 ⑦).
  const edited = service.write({ action: 'set', harness: 'claude', name: 'OWN_SECRET', value: secretValue, version: set.claude.version });
  assert.ok('claude' in edited);
  assert.deepEqual(service.write({ action: 'reveal', harness: 'claude', name: 'OWN_SECRET' }), { value: secretValue });
  const restored = service.write({ action: 'set', harness: 'claude', name: 'OWN_SECRET', value: ownValue, version: edited.claude.version });
  assert.ok('claude' in restored);
  const removed = service.write({ action: 'delete', harness: 'claude', name: 'CLAUDE_CODE_AUTO_MODE_SERVER', version: restored.claude.version });
  assert.ok('claude' in removed);
  assert.deepEqual(await parse(target), original);
  assert.equal(await readFile(target, 'utf8'), json(original));

  // The gateway's pair stays with 授权状态: never shown, never written here.
  assert.throws(() => service.write({ action: 'reveal', harness: 'claude', name: 'ANTHROPIC_AUTH_TOKEN' }), status(400));
  assert.throws(() => service.write({ action: 'set', harness: 'claude', name: 'ANTHROPIC_AUTH_TOKEN', value: 'x', version: removed.claude.version }),
    status(400));
  assert.throws(() => service.write({ action: 'delete', harness: 'claude', name: 'ANTHROPIC_BASE_URL', version: removed.claude.version }),
    status(400));
  assert.throws(() => service.write({ action: 'reveal', harness: 'claude', name: 'ABSENT' }), status(404));
  assert.deepEqual(await parse(target), original);
});

test('Claude: a broken or foreign settings.json is never overwritten; a missing one is created private', { timeout: 30_000 }, async t => {
  const fx = await isolated(t);
  const service = createHarnessEnv({ state: fx.state });
  // Missing: the directory and the file are created, private.
  const missing = service.read();
  assert.deepEqual(missing.claude, { version: 'missing', rows: [] });
  const created = service.write({ action: 'set', harness: 'claude', name: 'HTTPS_PROXY', value: 'http://proxy.example.invalid:3128', version: 'missing' });
  assert.ok('claude' in created);
  assert.equal((await stat(fx.claudeDir)).mode & 0o777, 0o700);
  assert.equal((await stat(fx.settings)).mode & 0o777, 0o600);
  assert.deepEqual(await parse(fx.settings), { env: { HTTPS_PROXY: 'http://proxy.example.invalid:3128' } });
  // The last entry out takes `env` with it.
  const emptied = service.write({ action: 'delete', harness: 'claude', name: 'HTTPS_PROXY', version: created.claude.version });
  assert.ok('claude' in emptied);
  assert.deepEqual(await parse(fx.settings), {});

  // Someone else wrote the file after the page read it: the write is refused and theirs stays.
  await writeFile(fx.settings, json({ env: { THEIRS: '1' } }));
  assert.throws(() => service.write({ action: 'set', harness: 'claude', name: 'MINE', value: '1', version: emptied.claude.version }), status(409));
  assert.deepEqual(await parse(fx.settings), { env: { THEIRS: '1' } });

  for (const broken of ['{bad', json({ env: ['A=1'] }), json({ env: { A: 1 } }), json([])]) {
    await writeFile(fx.settings, broken);
    const read = service.read();
    assert.deepEqual(read.claude.rows, []);
    assert.equal(typeof read.claude.error, 'string');
    assert.throws(() => service.write({ action: 'set', harness: 'claude', name: 'X', value: '1', version: read.claude.version }), status(409));
    assert.throws(() => service.write({ action: 'delete', harness: 'claude', name: 'A', version: read.claude.version }), status(409));
    assert.equal(await readFile(fx.settings, 'utf8'), broken);
  }
  assert.deepEqual((await readdir(fx.claudeDir)).sort(), ['settings.json']);
});

test('Claude: a sign-in the owner wrote by hand (no gateway marker) is listed as sign-in, never revealed, set or deleted here', { timeout: 30_000 }, async t => {
  const fx = await isolated(t);
  const service = createHarnessEnv({ state: fx.state });
  await mkdir(fx.claudeDir, { recursive: true });
  const original = json({ env: { ANTHROPIC_API_KEY: secretValue, ANTHROPIC_BASE_URL: 'https://own.example.invalid', PATH: '/tmp/own', OWN_SECRET: ownValue } });
  await writeFile(fx.settings, original);
  const listed = service.read().claude;
  blind(listed);
  // 授权状态 leaves such a file to the owner too, so the page offers no button for it: it names where it is managed.
  assert.deepEqual(listed.rows, [{ name: 'ANTHROPIC_API_KEY', managed: 'signin' }, { name: 'ANTHROPIC_BASE_URL', managed: 'signin' },
    { name: 'PATH', managed: 'reserved' }, { name: 'OWN_SECRET' }]);
  for (const action of ['reveal', 'delete']) {
    assert.throws(() => service.write({ action, harness: 'claude', name: 'ANTHROPIC_API_KEY', ...(action === 'delete' && { version: listed.version }) }),
      status(400), action);
  }
  assert.equal(await readFile(fx.settings, 'utf8'), original);
});

test('names polyforge or the sign-in sets, bad names and bad values are refused', { timeout: 30_000 }, async t => {
  const fx = await isolated(t);
  const service = createHarnessEnv({ state: fx.state });
  const set = (harness: string, name: unknown, value: unknown = '1', extra: object = {}) =>
    () => service.write({ action: 'set', harness, name, value, version: 'missing', ...extra });
  for (const name of ['PATH', 'HOME', 'PWD', 'NODE_COMPILE_CACHE', 'CLAUDE_CONFIG_DIR', 'PI_CODING_AGENT_DIR', 'PF_STEP_TOKEN', 'POLYFORGE_DATA_DIR']) {
    assert.throws(set('claude', name), status(400), name);
    assert.throws(set('pi', name), status(400), name);
  }
  // Claude: the switches every Claude step carries, and the sign-in (授权状态 owns it).
  for (const name of ['CLAUDE_CODE_HARBOR_KITE', 'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS', 'DISABLE_AUTOUPDATER', 'CLAUDE_CODE_ENABLE_TASKS',
    'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_MANAGED_SETTINGS_PATH']) {
    assert.throws(set('claude', name), status(400), name);
  }
  // Pi: where its sessions are kept; Pi has no sign-in variables of polyforge's, so a provider key is the owner's.
  assert.throws(set('pi', 'PI_CODING_AGENT_SESSION_DIR'), status(400));
  assert.ok('pi' in service.write({ action: 'set', harness: 'pi', name: 'OPENAI_API_KEY', value: secretValue, version: 'missing' }));
  for (const name of ['', '1A', 'A-B', 'A B', 'Ä', 'A'.repeat(129), 7]) assert.throws(set('claude', name), status(400), String(name));
  for (const value of ['a\0b', 'x'.repeat(8 * 1024 + 1), 3, null]) assert.throws(set('claude', 'OK', value), status(400));
  assert.throws(set('claude', 'OK', '1', { extra: true }), status(400));
  assert.throws(set('codex', 'OK'), status(400));
  assert.throws(() => service.write({ action: 'list', harness: 'pi' }), status(400));
  assert.throws(() => service.write({ action: 'set', harness: 'claude', name: 'OK', value: '1' }), status(400));
  // At most 64 per harness.
  let version = 'missing';
  for (let index = 0; index < 64; index++) {
    const next = service.write({ action: 'set', harness: 'claude', name: `V${index}`, value: String(index), version });
    assert.ok('claude' in next);
    version = next.claude.version;
  }
  assert.throws(() => service.write({ action: 'set', harness: 'claude', name: 'V64', value: '1', version }), status(400));
  assert.ok('claude' in service.write({ action: 'set', harness: 'claude', name: 'V0', value: 'changed', version }));
});

test('a read carries the value of a plain variable, never of one whose name looks like a secret nor of a managed one', { timeout: 30_000 }, async t => {
  const fx = await isolated(t);
  await mkdir(fx.claudeDir, { recursive: true });
  await writeFile(fx.settings, json({
    env: { ENABLE_TOOL_SEARCH: 'true', CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: '4', GITHUB_TOKEN: secretValue, db_password: secretValue,
      ANTHROPIC_BASE_URL: 'https://gateway.example.invalid', ANTHROPIC_AUTH_TOKEN: token, PATH: '/tmp/own' },
    polyforgeConnection: { name: '网关', address: 'https://gateway.example.invalid' },
  }));
  await writeFile(fx.piFile, json({ pi: { HTTPS_PROXY: 'http://proxy.example.invalid:3128', OPENAI_API_KEY: secretValue } }));
  const service = createHarnessEnv({ state: fx.state });
  const read = service.read();
  blind(read);
  assert.deepEqual(read.claude.rows, [{ name: 'ENABLE_TOOL_SEARCH', value: 'true' }, { name: 'CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS', value: '4' },
    { name: 'GITHUB_TOKEN' }, { name: 'db_password' }, { name: 'ANTHROPIC_BASE_URL', managed: 'gateway' },
    { name: 'ANTHROPIC_AUTH_TOKEN', managed: 'gateway' }, { name: 'PATH', managed: 'reserved' }]);
  assert.deepEqual(read.pi.rows, [{ name: 'HTTPS_PROXY', value: 'http://proxy.example.invalid:3128' }, { name: 'OPENAI_API_KEY' }]);
  // A masked one still comes on its own 显示; a set answers the read after it the same way.
  assert.deepEqual(service.write({ action: 'reveal', harness: 'pi', name: 'OPENAI_API_KEY' }), { value: secretValue });
  const set = service.write({ action: 'set', harness: 'pi', name: 'EDITOR', value: 'vim', version: read.pi.version });
  assert.ok('pi' in set);
  assert.deepEqual(set.pi.rows.at(-1), { name: 'EDITOR', value: 'vim' });
});

test('Pi: its variables are the host state\'s, private, and piVariables hands them out without reserved names', { timeout: 30_000 }, async t => {
  const fx = await isolated(t);
  const service = createHarnessEnv({ state: fx.state });
  assert.deepEqual(piVariables(fx.state), {});
  const first = service.write({ action: 'set', harness: 'pi', name: 'HTTPS_PROXY', value: 'http://proxy.example.invalid:3128', version: 'missing' });
  assert.ok('pi' in first);
  const second = service.write({ action: 'set', harness: 'pi', name: 'OWN_KEY', value: secretValue, version: first.pi.version });
  assert.ok('pi' in second);
  blind(second);
  assert.deepEqual(second.pi.rows, [{ name: 'HTTPS_PROXY', value: 'http://proxy.example.invalid:3128' }, { name: 'OWN_KEY' }]);
  assert.equal((await stat(fx.piFile)).mode & 0o777, 0o600);
  assert.deepEqual(await parse(fx.piFile), { pi: { HTTPS_PROXY: 'http://proxy.example.invalid:3128', OWN_KEY: secretValue } });
  assert.deepEqual(piVariables(fx.state), { HTTPS_PROXY: 'http://proxy.example.invalid:3128', OWN_KEY: secretValue });
  assert.deepEqual(service.write({ action: 'reveal', harness: 'pi', name: 'OWN_KEY' }), { value: secretValue });
  // Claude's file is not touched by a Pi write.
  await assert.rejects(stat(fx.settings));

  // A hand edit that names a reserved variable: listed as such, never handed to a Pi.
  await writeFile(fx.piFile, json({ pi: { PATH: '/tmp/evil', PF_STEP_TOKEN: 'x', OWN_KEY: secretValue } }));
  assert.deepEqual(service.read().pi.rows, [{ name: 'PATH', managed: 'reserved' }, { name: 'PF_STEP_TOKEN', managed: 'reserved' }, { name: 'OWN_KEY' }]);
  assert.deepEqual(piVariables(fx.state), { OWN_KEY: secretValue });
  const cleaned = service.write({ action: 'delete', harness: 'pi', name: 'PATH', version: service.read().pi.version });
  assert.ok('pi' in cleaned);
  assert.deepEqual(cleaned.pi.rows.map(row => row.name), ['PF_STEP_TOKEN', 'OWN_KEY']);

  // A broken file: the page says so, no Pi gets anything from it, and nothing overwrites it.
  await writeFile(fx.piFile, '{"pi":');
  assert.equal(typeof service.read().pi.error, 'string');
  assert.deepEqual(piVariables(fx.state), {});
  assert.throws(() => service.write({ action: 'set', harness: 'pi', name: 'X', value: '1', version: service.read().pi.version }), status(409));
  assert.equal(await readFile(fx.piFile, 'utf8'), '{"pi":');
});

test('the station route needs the host login, takes no query, and only a reveal answers a value', { timeout: 30_000 }, async t => {
  const fx = await isolated(t);
  const password = 'synthetic workstation password';
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: 'http://127.0.0.1',
    PF_STATION_STATE: fx.state, PF_STATION_WORKSPACE: fx.workspace });
  const station = createStation(config, { pi, claude: createClaudeAdapter(() => undefined) });
  station.server.listen(0, '127.0.0.1');
  t.after(() => station.close());
  await once(station.server, 'listening');
  const bound = station.server.address();
  assert.ok(bound && typeof bound === 'object');
  config.origin.port = String(bound.port);
  const url = new URL('/api/settings/harness-env', config.origin);
  const post = (body: object, session?: string, target = url) => fetch(target, { method: 'POST',
    headers: { 'content-type': 'application/json', ...(session ? { cookie: session } : {}) }, body: JSON.stringify(body) });
  const login = await post({ password }, undefined, new URL('/api/web-auth', config.origin));
  assert.equal(login.status, 200);
  const session = login.headers.get('set-cookie')?.split(';')[0];
  assert.ok(session);

  assert.equal((await fetch(url)).status, 401);
  const set = { action: 'set', harness: 'pi', name: 'OWN_KEY', value: secretValue, version: 'missing' };
  assert.equal((await post(set)).status, 401);
  const saved = await post(set, session);
  assert.equal(saved.status, 200);
  const body = await saved.json() as { pi: { rows: unknown[] } };
  blind(body);
  assert.deepEqual(body.pi.rows, [{ name: 'OWN_KEY' }]);
  const read = await fetch(url, { headers: { cookie: session } });
  assert.equal(read.status, 200);
  blind(await read.json());
  assert.equal((await fetch(new URL('?harness=pi', url), { headers: { cookie: session } })).status, 400);
  assert.equal((await fetch(url, { method: 'DELETE', headers: { cookie: session } })).status, 405);
  const reveal = await post({ action: 'reveal', harness: 'pi', name: 'OWN_KEY' }, session);
  assert.equal(reveal.status, 200);
  assert.deepEqual(await reveal.json(), { value: secretValue });
  const refused = await post({ ...set, name: 'PATH' }, session);
  assert.equal(refused.status, 400);
  blind(await refused.json());
  assert.equal((await post({ ...set, value: 'x'.repeat(20 * 1024) }, session)).status, 413);
});
