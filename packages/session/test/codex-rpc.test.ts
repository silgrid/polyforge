// carries: packages/session/src/codex-rpc.ts
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { lstat, mkdtemp, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { codexHome } from '../src/codex-account.ts';
import { attachCodex, codexArgs, codexCall, CodexError, codexHandshake, codexStepHome } from '../src/codex-rpc.ts';

function alive(pid: number): boolean {
  try { return process.kill(pid, 0); } catch { return false; }
}

const T = { timeout: 30_000 };
const server = `#!${process.execPath}
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const log = line => appendFileSync(import.meta.dirname + '/log.jsonl', JSON.stringify(line) + '\\n');
const send = message => process.stdout.write(JSON.stringify(message) + '\\n');
log({ pid: process.pid, argv: process.argv.slice(2), home: process.env.CODEX_HOME ?? null, password: process.env.PF_STATION_PASSWORD ?? null });
if (process.env.HOME.endsWith('stubborn')) { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); }
createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  log(message);
  if (message.method === 'initialize') send({ id: message.id, result: { userAgent: 'fake' } });
  if (message.method === 'echo') { send({ method: 'seen', params: message.params }); send({ id: message.id, result: message.params }); }
  if (message.method === 'refuse') send({ id: message.id, error: { code: -32600, message: 'device code login is disabled' } });
  if (message.method === 'ask') for (const [id, method] of [[0, 'known'], [1, 'unheard-of']]) send({ id, method, params: { n: id } });
  if (message.method === 'die') { process.stderr.write('broken config'); process.exit(3); }
});
`;

async function setup(t: TestContext, home = 'home') {
  const dir = await mkdtemp(join(tmpdir(), 'pf-codex-rpc-'));
  const saved = { HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME, PF_STATION_PASSWORD: process.env.PF_STATION_PASSWORD };
  t.after(async () => {
    for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    await rm(dir, { recursive: true, force: true });
  });
  Object.assign(process.env, { HOME: join(dir, home), CODEX_HOME: '/elsewhere', PF_STATION_PASSWORD: 'fixture' });
  const binary = join(dir, 'codex.mjs');
  await writeFile(binary, server, { mode: 0o700 });
  const log = async () => (await readFile(join(dir, 'log.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as Record<string, any>);
  return { dir, binary, log };
}

test('a call starts Codex on ~/.codex, shakes hands, answers, and leaves no process', T, async t => {
  const { binary, log } = await setup(t);
  const seen: unknown[] = [];
  const answer = await codexCall(binary, rpc => rpc.call<{ text: string }>('echo', { text: '你好' }),
    { timeoutMs: 20_000, onNotify: (method, params) => seen.push([method, params]) });
  assert.deepEqual(answer, { text: '你好' });
  assert.deepEqual(seen, [['seen', { text: '你好' }]]);
  const [start, hello, ready] = await log();
  assert.deepEqual(start.argv, codexArgs());
  assert.deepEqual([start.home, start.password], [null, null], 'neither a foreign CODEX_HOME nor the host password');
  assert.deepEqual([hello.method, hello.params.capabilities], ['initialize', { experimentalApi: true }]);
  assert.deepEqual([ready.method, ready.id], ['initialized', undefined]);
  assert.equal(alive(start.pid), false);
  await codexCall(binary, async () => {}, { timeoutMs: 20_000, env: { CODEX_HOME: '/step/home' } });
  assert.equal((await log()).findLast(line => line.argv)!.home, '/step/home');
});

test('what Codex refuses is an error in its own words; one that dies says why', T, async t => {
  const { binary } = await setup(t);
  await assert.rejects(codexCall(binary, rpc => rpc.call('refuse'), { timeoutMs: 20_000 }),
    error => error instanceof CodexError && error.code === -32600 && error.message === 'device code login is disabled');
  await assert.rejects(codexCall(binary, rpc => rpc.call('die'), { timeoutMs: 20_000 }), /^Error: Codex exited \(3\): broken config$/);
});

test('a cancel and a timeout end the call and the process, also one that ignores the polite stop', T, async t => {
  const { binary, log } = await setup(t, 'stubborn');
  const stop = new AbortController();
  await assert.rejects(codexCall(binary, () => { stop.abort(new Error('cancelled')); return new Promise(() => {}); }, { signal: stop.signal, timeoutMs: 20_000 }), /cancelled/);
  await assert.rejects(codexCall(binary, () => new Promise(() => {}), { timeoutMs: 1_000 }), { name: 'TimeoutError' });
  const pids = (await log()).filter(line => line.argv).map(line => line.pid as number);
  assert.deepEqual(pids.map(pid => alive(pid)), [false, false]);
});

test('a request the host knows waits for its answer; an unknown one is refused as such', T, async t => {
  const { binary, log } = await setup(t);
  const child = spawn(binary, codexArgs(), { stdio: 'pipe' });
  const answer = Promise.withResolvers<unknown>();
  const lines: string[] = [];
  const rpc = attachCodex(child, { onRequest: method => method === 'known' ? answer.promise : undefined, onLine: line => lines.push(line) });
  await codexHandshake(rpc);
  void rpc.call('ask').catch(() => {});
  const answered = async (id: number) => {
    for (;;) {
      const found = (await log()).find(line => line.id === id);
      if (found) return found;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  assert.deepEqual((await answered(1)).error, { code: -32601, message: 'Unsupported request: unheard-of' });
  assert.equal((await log()).some(line => line.id === 0), false);
  answer.resolve({ decision: 'accept' });
  assert.deepEqual((await answered(0)).result, { decision: 'accept' });
  assert.equal(lines.length, 3, 'every line Codex wrote');
  rpc.closeInput();
  await rpc.exited;
});

test('a step starts without the user\'s settings and skills, and turns the web search off with its network', () => {
  const settings = (args: string[]) => args.filter((_, at) => args[at - 1] === '-c');
  assert.equal(codexArgs()[0], 'app-server');
  assert.deepEqual(settings(codexArgs()), ['cli_auth_credentials_store="file"', 'features.omit_skill_descriptions=false']);
  assert.deepEqual(settings(codexArgs({ network: 'open' })), ['cli_auth_credentials_store="file"']);
  assert.deepEqual(settings(codexArgs({ network: 'off' })), ['cli_auth_credentials_store="file"', 'web_search="disabled"']);
});

test('the step directory holds one fixed config, and its sign-in is a link to the user\'s', T, async t => {
  const { dir } = await setup(t);
  const state = join(dir, 'state');
  const [home] = await Promise.all([codexStepHome(state), codexStepHome(state)]);
  assert.equal(home, join(state, 'codex-step'));
  assert.equal(codexHome(), join(dir, 'home', '.codex'));
  for (const name of ['auth.json', 'auth.lock']) assert.equal(await readlink(join(home, name)), join(codexHome(), name));
  const config = await readFile(join(home, 'config.toml'), 'utf8');
  assert.match(config, /^project_doc_max_bytes = 0$/m);
  await writeFile(join(home, 'config.toml'), 'model = "other"\n');
  await writeFile(join(home, 'auth.json'), '{"fixture":true}');
  assert.equal(await readFile(join(codexHome(), 'auth.json'), 'utf8'), '{"fixture":true}', 'a write goes to the user\'s own');
  await rm(join(home, 'auth.lock'));
  await writeFile(join(home, 'auth.lock'), '');
  await codexStepHome(state);
  assert.equal(await readFile(join(home, 'config.toml'), 'utf8'), config);
  assert.equal((await lstat(join(home, 'auth.lock'))).isSymbolicLink(), true);
});
