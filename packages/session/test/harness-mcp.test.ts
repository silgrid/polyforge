// carries: packages/session/src/harness/mcp.ts packages/session/src/adapters/claude-options.ts packages/session/src/adapters/pi-options.ts packages/session/src/claude-account.ts
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { mcpHome } from '../../../test/fixtures/harness-mcp.mts';
import { later } from '../../../test/fixtures/teardown.ts';
import { createHarnessMcp } from '../src/harness/mcp.ts';
import { saveAccounts } from '../src/harness/account/saved.ts';

const T = { timeout: 30_000 };
const mcpOf = (h: ReturnType<typeof mcpHome>) => createHarnessMcp({ state: h.state, executable: harness => h.binaries[harness], piEnv: () => ({ OWN_TOKEN: 'own' }) });
const names = { default: '默认账号', b: '第二个' };

test('the list holds names and addresses alone: a host and its port, or the program and its first argument unless an option may take it', T, t => {
  const h = mcpHome(t);
  const mcp = mcpOf(h);
  for (const harness of ['pi', 'claude'] as const) {
    assert.deepEqual(mcp.read(harness), { servers: [] });
    h.servers(harness, {
      docs: { type: 'http', url: 'https://user:S-USER@docs.example.test/mcp/S-PATH?api_key=S-QUERY', headers: { Authorization: 'Bearer S-HEADER' } },
      files: { command: '/usr/local/bin/npx', args: ['-y', '@scope/server', '--token', 'S-ARG'], env: { TOKEN: 'S-ENV' } },
      bare: { command: 'server' },
      local: { url: 'http://localhost:3001/mcp' },
      key: { command: 'my-mcp-server', args: ['--api-key', 'S-VALUE'] },
      short: { command: 'server', args: ['-k', 'S-SHORT'] },
      yes: { command: 'npx', args: ['--yes', '@scope/other'] },
      from: { command: 'uvx', args: ['--from', 'git+https://S-GIT@example.test/o/r', 'srv'] },
    });
    const list = mcp.read(harness);
    assert.deepEqual(list, { servers: [{ name: 'docs', address: 'docs.example.test' }, { name: 'files', address: 'npx @scope/server' },
      { name: 'bare', address: 'server' }, { name: 'local', address: 'localhost:3001' }, { name: 'key', address: 'my-mcp-server' }, { name: 'short', address: 'server' },
      { name: 'yes', address: 'npx @scope/other' }, { name: 'from', address: 'uvx' }] });
    assert.doesNotMatch(JSON.stringify(list), /S-/);
  }
  assert.deepEqual(h.calls(), []);
});

test('adding and removing go through each harness\'s own command, Claude Code\'s for the whole user and with its secrets on stdin', T, async t => {
  const h = mcpHome(t);
  const mcp = mcpOf(h);
  saveAccounts(h.state, 'claude', { names, picked: 'b' });
  const web = { url: 'https://docs.example.test/mcp', secrets: 'Authorization: Bearer a:b=c\n\nX-Key: k' };
  const local = { command: 'npx  -y @scope/server', secrets: 'TOKEN=a=b: c' };
  await mcp.add('claude', { name: 'docs', ...web });
  await mcp.add('claude', { name: 'files', ...local });
  await mcp.add('claude', { name: 'plain', url: 'https://plain.example.test', secrets: '' });
  assert.deepEqual(await mcp.remove('claude', 'plain'), { servers: [{ name: 'docs', address: 'docs.example.test' }, { name: 'files', address: 'npx @scope/server' }] });
  await mcp.add('pi', { name: 'docs', ...web });
  await mcp.add('pi', { name: 'files', ...local });
  await mcp.add('pi', { name: 'plain', command: 'server', secrets: '' });
  assert.deepEqual(await mcp.remove('pi', 'docs'), { servers: [{ name: 'files', address: 'npx @scope/server' }, { name: 'plain', address: 'server' }] });
  const add = (name: string) => ['mcp', 'add-json', '-s', 'user', name, '-'];
  const claude = { harness: 'claude', configDir: null, token: null }, pi = { harness: 'pi', configDir: null, token: 'own' };
  assert.deepEqual(h.calls(), [
    { ...claude, args: add('docs'), input: { type: 'http', url: 'https://docs.example.test/mcp', headers: { Authorization: 'Bearer a:b=c', 'X-Key': 'k' } } },
    { ...claude, args: add('files'), input: { type: 'stdio', command: 'npx', args: ['-y', '@scope/server'], env: { TOKEN: 'a=b: c' } } },
    { ...claude, args: add('plain'), input: { type: 'http', url: 'https://plain.example.test', headers: {} } },
    { ...claude, args: ['mcp', 'remove', '-s', 'user', 'plain'] },
    { ...pi, args: ['mcp', 'add', 'docs', '--url', 'https://docs.example.test/mcp', '--header', 'Authorization=Bearer a:b=c', '--header', 'X-Key=k'] },
    { ...pi, args: ['mcp', 'add', 'files', '--env', 'TOKEN=a=b: c', '--', 'npx', '-y', '@scope/server'] },
    { ...pi, args: ['mcp', 'add', 'plain', '--', 'server'] },
    { ...pi, args: ['mcp', 'remove', 'docs'] },
  ]);
});

test('a refused command reaches the page in its own words; a secret line that does not read is named without its text', T, async t => {
  const h = mcpHome(t);
  const mcp = mcpOf(h);
  for (const harness of ['pi', 'claude'] as const) {
    await assert.rejects(mcp.add(harness, { name: 'refused', url: 'https://x.example.test', secrets: '' }), { detail: 'Invalid name refused.' });
    await assert.rejects(mcp.remove(harness, 'gone'), { detail: 'No MCP server named "gone"' });
    const before = h.calls().length;
    await assert.rejects(mcp.add(harness, { name: 'docs', url: 'https://x.example.test', secrets: 'S-LINE' }), { detail: '请求头每行写成「名字: 值」。' });
    await assert.rejects(mcp.add(harness, { name: 'files', command: 'server', secrets: 'S-LINE' }), { detail: '环境变量每行写成「名字=值」。' });
    assert.equal(h.calls().length, before);
  }
});

test('Pi\'s states are read though its command exits 1; a server it says nothing of is not connected, one not on the list is left out', T, async t => {
  const h = mcpHome(t);
  h.servers('pi', Object.fromEntries(['good', 'login', 'off', 'bad', 'unsaid'].map(name => [name, { command: name }])));
  h.states({ pi: { good: 'connected', login: 'needs-auth', off: 'disabled', bad: 'failed', project: 'connected' } });
  const checked = await mcpOf(h).check('pi');
  assert.deepEqual(checked, { servers: [{ name: 'good', address: 'good', state: 'connected' },
    { name: 'login', address: 'login', state: 'sign-in', signIn: 'pi mcp login login' }, { name: 'off', address: 'off', state: 'disabled' },
    { name: 'bad', address: 'bad', state: 'failed' }, { name: 'unsaid', address: 'unsaid', state: 'failed' }] });
  assert.doesNotMatch(JSON.stringify(checked), /S-/);
  assert.deepEqual(h.calls().map(({ args, token }) => [args, token]), [[['mcp', 'list', '--json'], 'own']]);
});

test('Claude Code is asked each second until no server is connecting any more, past the five seconds other probes give it', T, async t => {
  const h = mcpHome(t);
  h.servers('claude', { good: { command: 'good' }, login: { url: 'https://login.example.test' }, unsaid: { command: 'unsaid' } });
  h.states({ claude: { good: 'connected', login: 'needs-auth', 'claude.ai Docs': 'connected' }, pendingFor: 6 });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let checked: unknown;
  const checking = mcpOf(h).check('claude').then(value => { checked = value; });
  const asked = () => h.calls().filter(call => call.asked === 'mcp_status').length;
  while (!asked()) await delay(10);
  for (let ms = 0; !checked && ms < 30_000; ms += 100) {
    t.mock.timers.tick(100);
    await delay(10);
  }
  await checking;
  assert.equal(asked(), 7);
  assert.deepEqual(checked, { servers: [{ name: 'good', address: 'good', state: 'connected' },
    { name: 'login', address: 'login.example.test', state: 'sign-in', signIn: 'claude mcp login --no-browser login' },
    { name: 'unsaid', address: 'unsaid', state: 'failed' }] });
});

test('a further account of Claude Code is checked as its sessions run, and its sign-in is the one in its own directory', T, async t => {
  const h = mcpHome(t);
  const mcp = mcpOf(h);
  h.servers('claude', { login: { url: 'https://login.example.test' } });
  h.states({ claude: { login: 'needs-auth' } });
  const signIn = async () => (await mcp.check('claude')).servers[0]!.signIn;
  saveAccounts(h.state, 'claude', { names, picked: 'default' });
  assert.equal(await signIn(), 'claude mcp login --no-browser login');
  saveAccounts(h.state, 'claude', { names, picked: 'b' });
  const dir = join(h.state, 'claude-accounts', 'b', '.claude');
  assert.equal(await signIn(), `CLAUDE_CONFIG_DIR='${dir}' claude --mcp-config="$HOME/.claude.json"`);
  const starts = h.calls().filter(call => call.args);
  assert.deepEqual(starts.map(call => [call.configDir, call.args!.includes(`--mcp-config=${join(h.home, '.claude.json')}`)]), [[null, false], [dir, true]]);
});

test('with no server there is nothing to start', T, async t => {
  const h = mcpHome(t);
  for (const harness of ['pi', 'claude'] as const) assert.deepEqual(await mcpOf(h).check(harness), { servers: [] });
  assert.deepEqual(h.calls(), []);
});

test('a server that outlives Claude Code goes with the check that started it', { timeout: 30_000 }, async t => {
  const h = mcpHome(t);
  h.servers('claude', { stays: { command: 'stays' } });
  h.states({ claude: { stays: 'connected' }, leaves: true });
  await mcpOf(h).check('claude');
  const { server } = h.calls().find(call => call.server)!;
  later(t, () => { try { process.kill(server!, 'SIGKILL'); } catch {} });
  const alive = () => { try { process.kill(server!, 0); return true; } catch { return false; } };
  assert.equal(alive(), true);
  for (const end = Date.now() + 10_000; alive() && Date.now() < end;) await delay(50);
  assert.equal(alive(), false);
});
