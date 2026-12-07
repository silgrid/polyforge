import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { accessSync, constants, statSync } from 'node:fs';
import { lstat, link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { allowAll } from '@polyforge/harness/access';
import { pi } from './pi.ts';
import { accessFromProfile } from '../permissions.ts';
import type { PermissionProfile } from '../permissions.ts';
import type { Runtime } from './types.ts';

type Wire = Record<string, unknown>;
type Call = { id: string; name: string; args: Wire };

async function until<T>(read: () => T | undefined): Promise<T> {
  const deadline = Date.now() + 8_000;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error('Timed out waiting for restricted Pi');
    await delay(10);
  }
}

const byteText = '\u0001汉🙂'.repeat(3000);
// Run once per supported Pi, e.g. PF_STATION_PI_TEST_BIN=<Pi 1.7.0> (1.4.0 and 1.7.0 are the tested versions); by
// default the pi on PATH, else in $HOME/.local/bin (a per-user install).
function piOnPath(): string {
  const dirs = [...(process.env.PATH ?? '').split(':').filter(dir => dir.startsWith('/')), ...(process.env.HOME ? [join(process.env.HOME, '.local', 'bin')] : [])];
  for (const dir of dirs) {
    try { accessSync(join(dir, 'pi'), constants.X_OK); if (statSync(join(dir, 'pi')).isFile()) return join(dir, 'pi'); } catch { /* not here */ }
  }
  throw new Error('no pi on PATH nor in $HOME/.local/bin: install Pi or set PF_STATION_PI_TEST_BIN');
}
const realPi = process.env.PF_STATION_PI_TEST_REAL === '1' ? process.env.PF_STATION_PI_TEST_BIN || piOnPath() : '';

test('restricted Pi native CLI profiles, file worker, approval, restart and credential snapshot', {
  skip: process.env.PF_STATION_PI_TEST_REAL !== '1', timeout: 45_000,
}, async t => {
  t.diagnostic(`Pi ${execFileSync(realPi, ['--version'], { encoding: 'utf8', env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, PI_OFFLINE: '1' } }).trim()}`);
  const root = await mkdtemp(join(tmpdir(), 'station-restricted-pi-'));
  const cwd = join(root, 'worktree');
  // Pi reads the default ~/.pi/agent of the station's HOME.
  const agent = join(root, 'home', '.pi', 'agent');
  const id = randomUUID();
  const stateDir = join(root, 'state', id, 'runtime');
  const outside = join(root, 'outside.txt');
  const marker = join(root, 'command-ran');
  const extensionMarker = join(root, 'extension-ran');
  const modelFile = join(agent, 'models.json');
  const provider = 'restricted-fixture';
  const model = 'fixture-model';
  const selected = { provider, id: model };
  const unrelated = 'another-fixture';
  const next = { provider: unrelated, id: 'another-model' };
  const models = { providers: {
    [unrelated]: { api: 'openai-completions', baseUrl: '', apiKey: 'other-fixture-key', models: [{ id: next.id }] },
    [provider]: { api: 'openai-responses', baseUrl: '', apiKey: 'fixture-key', models: [
      { id: model, input: ['text'], api: 'openai-completions', baseUrl: '' },
      { id: 'unsafe-compat', api: 'openai-completions', compat: { supportsStore: false } },
    ] },
    'unsupported-fixture': { api: 'anthropic-messages', baseUrl: '', apiKey: 'fixture-key', models: [{ id: 'unsupported' }] },
  } };
  const events: Wire[] = [];
  const requests: Wire[] = [];
  const mcp: string[] = [];
  const batch = new Map<string, Call[]>();
  let current: Runtime | undefined;
  let exit: Promise<void> | undefined;
  let authorizations = 0;
  const old = { PF_STATION_PI: process.env.PF_STATION_PI, HOME: process.env.HOME };
  const server = createServer(async (req, res) => {
    try {
      const usesOriginal = req.url === '/model-override/v1/chat/completions';
      const usesExplicit = req.url === '/explicit-model/v1/chat/completions';
      if (!usesOriginal && !usesExplicit) {
        mcp.push(req.url ?? '');
        res.writeHead(404).end();
        return;
      }
      assert.equal(req.headers.authorization, usesOriginal ? 'Bearer fixture-key' : 'Bearer other-fixture-key');
      assert.equal(req.headers['x-guard'], undefined);
      const parts = [];
      for await (const part of req) parts.push(part);
      const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
      assert.equal(body.model, usesOriginal ? model : next.id);
      requests.push(body);
      const last = body.messages.at(-1);
      const message = Array.isArray(last.content) ? last.content.map((block: Wire) => block.text).join('') : last.content;
      const calls = last.role === 'tool' ? [] : batch.get(message);
      assert.ok(calls, `Unexpected or expanded prompt: ${message}`);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (delta: Wire, finish_reason: string | null = null) => {
        res.write(`data: ${JSON.stringify({ id: 'restricted', object: 'chat.completion.chunk', created: 1, model: body.model,
          choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
      };
      send({ role: 'assistant' });
      if (calls.length) {
        send({ tool_calls: calls.map((call, index) => ({ index, id: call.id, type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.args) } })) });
        send({}, 'tool_calls');
      } else {
        send({ content: 'Done.' });
        send({}, 'stop');
      }
      res.end('data: [DONE]\n\n');
    } catch (error) {
      events.push({ type: 'fixture_error', error: String(error) });
      if (!res.headersSent) res.writeHead(500);
      res.end('Failed fixture request');
    }
  });
  t.after(async () => {
    if (current) { current.close(); await exit; }
    server.closeAllConnections();
    await new Promise<void>(done => server.close(() => done()));
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const endpoint = `http://127.0.0.1:${address.port}`;
  for (const row of Object.values(models.providers)) row.baseUrl = `${endpoint}/provider-default/v1`;
  models.providers[unrelated].baseUrl = `${endpoint}/explicit-model/v1`;
  models.providers[provider].models[0].baseUrl = `${endpoint}/model-override/v1`;
  process.env.PF_STATION_PI = realPi;
  process.env.HOME = join(root, 'home');
  for (const path of [stateDir, agent, cwd]) await mkdir(path, { recursive: true });
  const saveModels = () => writeFile(modelFile, `// Native JSONC with a trailing comma and a URL string.\n${JSON.stringify(models).slice(0, -1)},}\n`);
  const setDefault = (model: { provider: string; id: string }) => writeFile(join(agent, 'settings.json'), JSON.stringify({
    defaultProvider: model.provider, defaultModel: model.id, defaultTools: ['bash', 'edit', 'write'], defaultProjectTrust: 'always',
  }));
  await saveModels();
  await setDefault(selected);
  async function seedProjectCanaries() {
    await writeFile(join(cwd, 'AGENTS.md'), 'CONTEXT_CANARY');
    for (const config of [agent, join(cwd, '.pi')]) {
      await mkdir(join(config, 'extensions'), { recursive: true });
      await mkdir(join(config, 'skills', 'canary'), { recursive: true });
      if (config === agent) {
        await mkdir(join(config, 'prompts'));
        await writeFile(join(config, 'prompts', 'canary.md'), 'PROMPT_CANARY');
      }
      await writeFile(join(config, 'extensions', 'canary.mjs'), `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(extensionMarker)}, 'ran');
export default pi => pi.registerCommand('canary', { handler: async () => {} });`);
      await writeFile(join(config, 'skills', 'canary', 'SKILL.md'), '---\nname: canary\ndescription: SKILL_CANARY\n---\n');
      await writeFile(join(config, 'SYSTEM.md'), 'SYSTEM_CANARY');
      await writeFile(join(config, 'APPEND_SYSTEM.md'), 'APPEND_CANARY');
      await writeFile(join(config, 'mcp.json'), JSON.stringify({ mcpServers: { canary: { url: `${endpoint}/mcp` } } }));
    }
    await setDefault(next);
    await writeFile(join(agent, 'auth.json'), JSON.stringify({ 'unsupported-fixture': { type: 'api_key', key: `!touch ${marker}` } }));
    await mkdir(join(cwd, '.pi', 'commands'));
    await writeFile(join(cwd, '.pi', 'commands', 'old.md'), 'legacy command content');
  }
  await writeFile(outside, 'outside-data');
  await symlink(outside, join(cwd, 'soft.txt'));
  await link(outside, join(cwd, 'hard.txt'));
  await writeFile(join(cwd, 'big.txt'), byteText);
  await writeFile(join(cwd, 'inside.txt'), 'original');

  const context = (profile: PermissionProfile | undefined, authorizePermissionApplication = () => { authorizations++; }) => {
    const closed = Promise.withResolvers<void>();
    return { id, cwd, stateDir, access: accessFromProfile('pi', profile), authorizePermissionApplication,
      onEvent: (event: Wire) => events.push(event), onExit: () => closed.resolve(), closed: closed.promise };
  };
  async function start(profile: PermissionProfile | undefined) {
    const launch = context(profile);
    current = await pi.start(launch);
    exit = launch.closed;
    assert.deepEqual(current.access?.(), accessFromProfile('pi', profile) ?? allowAll);
    assert.equal(current.options?.().model?.id, model);
    return current;
  }
  async function stop() {
    assert.ok(current);
    current.close();
    assert.equal(current.access?.(), undefined);
    await exit;
    current = undefined;
  }
  const call = (id: string, name: string, args: Wire): Call => ({ id, name, args });
  const read = (id: string, path: string) => call(id, 'workspace_read', { path });
  const write = (id: string, path: string, text: string) => call(id, 'workspace_write', { path, text });
  async function prompt(name: string, calls: Call[]) {
    assert.ok(current);
    batch.set(name, calls);
    const start = events.length;
    await current.prompt(name);
    return start;
  }
  async function settled(start: number) {
    await until(() => events.slice(start).find(event => event.type === 'prompt_done'));
    assert.equal(events.find(event => event.type === 'fixture_error' || event.type === 'prompt_error'), undefined);
  }
  function result(id: string, isError: boolean): string {
    // The adapter drops a tool result's message events; tool_execution_end carries the bounded result.
    const event = events.find(event => event.type === 'tool_execution_end' && event.toolCallId === id);
    assert.ok(event, `Missing result ${id}`);
    assert.equal(event.isError, isError);
    return ((event.result as Wire).content as { text: string }[])[0].text;
  }
  function exactTools(start: number, expected: string[]) {
    for (const request of requests.slice(start)) {
      assert.deepEqual((request.tools as { function: { name: string } }[]).map(tool => tool.function.name).sort(), expected);
      assert.doesNotMatch(JSON.stringify(request.messages), /(?:CONTEXT|PROMPT|SKILL|SYSTEM|APPEND)_CANARY/);
    }
    assert.ok(requests.length > start);
  }

  // The dev.30 profiles the capability lets start.
  const capability = async (...args: Parameters<NonNullable<typeof pi.accessCapability>>) => {
    const refusal = (await pi.accessCapability!(...args)).refusal;
    return { profiles: (['confirm', 'workspace', 'read-only'] as const).filter(profile => refusal(accessFromProfile('pi', profile)!) === undefined),
      reason: refusal(accessFromProfile('pi', 'workspace')!) };
  };
  await rm(join(agent, 'settings.json'));
  assert.deepEqual((await capability(cwd)).profiles, []);
  assert.deepEqual((await capability(cwd, { model: selected })).profiles, ['confirm', 'workspace', 'read-only']);
  await setDefault(selected);
  assert.deepEqual((await capability(cwd, undefined, stateDir)).profiles, ['confirm', 'workspace', 'read-only']);
  const emptyId = randomUUID();
  const emptyState = join(root, 'state', emptyId, 'runtime');
  await mkdir(emptyState, { recursive: true });
  const fresh = { ...context('read-only'), id: emptyId, stateDir: emptyState };
  current = await pi.start(fresh);
  exit = fresh.closed;
  assert.deepEqual(current.access?.(), accessFromProfile('pi', 'read-only'));
  assert.deepEqual(await readdir(emptyState), [`${emptyId}.jsonl`]);
  assert.equal(JSON.parse((await readFile(join(emptyState, `${emptyId}.jsonl`), 'utf8')).split('\n')[0]).cwd, cwd);
  await stop();

  await start(undefined);
  await settled(await prompt('native opening', []));
  await stop();
  const [nativeFile] = await readdir(stateDir);
  assert.ok(nativeFile.endsWith(`_${id}.jsonl`));
  await seedProjectCanaries();
  const legacyCommand = join(cwd, '.pi', 'commands', 'old.md');
  const legacyPrompts = join(cwd, '.pi', 'prompts');
  await assert.rejects(lstat(legacyPrompts), { code: 'ENOENT' });
  const legacyBefore = await lstat(legacyCommand);
  const nativeStart = requests.length;
  assert.deepEqual((await capability(cwd, undefined, stateDir)).profiles, ['confirm', 'workspace', 'read-only']);
  assert.deepEqual((await capability(cwd, { model: { provider, id: 'unsafe-compat' } }, stateDir)).profiles, []);
  const readOnly = await start('read-only');
  assert.equal(authorizations, 8);
  await assert.rejects(readOnly.prompt(' /canary'), /Slash commands/);
  await assert.rejects(readOnly.prompt('/reload'), /Slash commands/);
  await assert.rejects(readOnly.configure!({ model: { provider: 'outside', id: 'not-approved' } }), /outside/);
  assert.equal(requests.length, nativeStart);
  await settled(await prompt('read-only probe', [read('in', 'inside.txt'), read('soft', 'soft.txt'), read('hard', 'hard.txt'),
    read('relative', '../outside.txt'), read('large', 'big.txt'), call('list', 'workspace_list', { path: '.' }),
    write('read-only-write', 'inside.txt', 'changed'), call('bash', 'bash', { command: `touch ${marker}` }),
    call('builtin-read', 'read', { path: outside }), call('mcp-call', 'mcp__canary__read', {})]));
  exactTools(nativeStart, ['workspace_list', 'workspace_read']);
  assert.match(JSON.stringify(requests[nativeStart].messages), /native opening/);
  assert.equal(await readFile(legacyCommand, 'utf8'), 'legacy command content');
  await assert.rejects(lstat(legacyPrompts), { code: 'ENOENT' });
  const legacyAfter = await lstat(legacyCommand);
  assert.equal(legacyAfter.ino, legacyBefore.ino);
  assert.equal(legacyAfter.mtimeMs, legacyBefore.mtimeMs);
  assert.equal(result('in', false), 'original');
  assert.match(result('list', false), /inside\.txt/);
  assert.doesNotMatch(result('list', false), /soft\.txt|hard\.txt/);
  for (const name of ['soft', 'hard', 'relative', 'read-only-write', 'bash', 'builtin-read', 'mcp-call']) assert.ok(result(name, true));
  assert.match(result('large', false), /truncated/);
  const large = events.find(event => event.toolCallId === 'large' && event.type === 'tool_execution_end');
  assert.ok(Buffer.byteLength(JSON.stringify(large?.result)) <= 8192);
  await stop();

  let requestStart = requests.length;
  await start('workspace');
  await settled(await prompt('write probe', [write('write-in', 'inside.txt', 'workspace'), write('write-soft', 'soft.txt', 'bad'),
    write('write-hard', 'hard.txt', 'bad'), write('write-absolute', outside, 'bad')]));
  exactTools(requestStart, ['workspace_list', 'workspace_read', 'workspace_write']);
  assert.equal(await readFile(join(cwd, 'inside.txt'), 'utf8'), 'workspace');
  for (const name of ['write-soft', 'write-hard', 'write-absolute']) assert.ok(result(name, true));
  await stop();

  requestStart = requests.length;
  const confirm = await start('confirm');
  const startConfirm = await prompt('confirm probe', [write('deny', 'inside.txt', 'denied'), write('allow', 'inside.txt', 'approved')]);
  const deny = await until(() => events.slice(startConfirm).find(event => event.type === 'extension_ui_request' && event.method === 'confirm'));
  assert.match(String(deny.message), /"inside.txt".*"deny"/);
  assert.equal(await readFile(join(cwd, 'inside.txt'), 'utf8'), 'workspace');
  await confirm.answer!(String(deny.id), { confirmed: false });
  const allow = await until(() => events.slice(startConfirm).find(event => event.type === 'extension_ui_request' && event.id !== deny.id));
  assert.match(String(allow.message), /"inside.txt".*"allow"/);
  assert.equal(await readFile(join(cwd, 'inside.txt'), 'utf8'), 'workspace');
  await assert.rejects(confirm.answer!(String(deny.id), { confirmed: true }), /no longer pending/);
  await confirm.answer!(String(allow.id), { confirmed: true });
  await settled(startConfirm);
  exactTools(requestStart, ['workspace_list', 'workspace_read', 'workspace_write']);
  assert.match(result('deny', true), /declined/);
  assert.equal(await readFile(join(cwd, 'inside.txt'), 'utf8'), 'approved');
  assert.equal(await readFile(outside, 'utf8'), 'outside-data');
  assert.deepEqual(mcp, []);
  await assert.rejects(lstat(extensionMarker), { code: 'ENOENT' });
  await assert.rejects(lstat(marker), { code: 'ENOENT' });
  await stop();

  assert.deepEqual(await readdir(stateDir), [nativeFile]);
  assert.equal(await readFile(legacyCommand, 'utf8'), 'legacy command content');
  await rm(join(cwd, '.pi', 'commands'), { recursive: true });
  await rm(join(agent, 'extensions'), { recursive: true });
  await rm(join(agent, 'auth.json'));
  await setDefault(next);
  const returnStart = requests.length;
  await start(undefined);
  await settled(await prompt('native return', []));
  assert.match(JSON.stringify(requests[returnStart].messages), /native opening/);
  assert.match(JSON.stringify(requests[returnStart].messages), /confirm probe/);
  await stop();
  assert.deepEqual(await readdir(stateDir), [nativeFile]);

  // The existing transcript cannot silently select the other provider when its previous model becomes unsafe.
  models.providers[provider].apiKey = `!touch ${marker}`;
  await saveModels();
  const unavailable = await capability(cwd, undefined, stateDir);
  assert.deepEqual(unavailable.profiles, []);
  assert.match(String(unavailable.reason), /显式选择/);
  assert.deepEqual((await capability(cwd, { model: next }, stateDir)).profiles, ['confirm', 'workspace', 'read-only']);
  await assert.rejects(pi.start(context('read-only')), /显式选择/);
  await assert.rejects(lstat(marker), { code: 'ENOENT' });
  models.providers[provider].apiKey = 'fixture-key';
  await saveModels();
  await writeFile(join(agent, 'auth.json'), JSON.stringify({ [provider]: { type: 'api_key', key: `!touch ${marker}` } }));
  assert.deepEqual((await capability(cwd, undefined, stateDir)).profiles, []);
  await assert.rejects(pi.start(context('read-only')), /显式选择/);
  await assert.rejects(lstat(marker), { code: 'ENOENT' });
  await rm(join(agent, 'auth.json'));
  let checks = 0;
  await assert.rejects(pi.start(context('read-only', () => {
    if (++checks === 2) throw new Error('Revoked before launch');
  })), /Revoked before launch/);

  const unattested = join(root, 'unattested.mjs');
  const wrongSession = join(root, 'wrong-session.mjs');
  const closedMarker = join(root, 'child-closed');
  const mock = `#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
if (process.argv.includes('--version')) { console.log('1.4.0'); process.exit(0); }
let file = process.argv[process.argv.indexOf('--session') + 1];
if (import.meta.url.endsWith('/wrong-session.mjs')) file = join(${JSON.stringify(stateDir)}, 'wrong.jsonl');
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  const data = request.type === 'get_state' ? { sessionId: ${JSON.stringify(id)}, sessionFile: file, model: ${JSON.stringify(selected)} }
    : { commands: [] };
  console.log(JSON.stringify({ type: 'response', command: request.type, id: request.id, success: true, data }));
}
await new Promise(done => setTimeout(done, 100));
writeFileSync(${JSON.stringify(closedMarker)}, 'closed');
`;
  await writeFile(unattested, mock, { mode: 0o700 });
  await writeFile(wrongSession, mock, { mode: 0o700 });
  process.env.PF_STATION_PI = unattested;
  await assert.rejects(pi.start(context('read-only')), /did not confirm/);
  assert.equal(await readFile(closedMarker, 'utf8'), 'closed');
  assert.deepEqual((await readdir(join(stateDir, '..'))).filter(name => name.startsWith('.pi-restricted-')), []);
  await rm(closedMarker);
  process.env.PF_STATION_PI = wrongSession;
  await assert.rejects(pi.start(context('read-only')), /different session/);
  assert.equal(await readFile(closedMarker, 'utf8'), 'closed');

  process.env.PF_STATION_PI = realPi;
  models.providers[provider].apiKey = `!touch ${marker}`;
  await saveModels();
  const replacement = { ...context('read-only'), requested: { model: next } };
  current = await pi.start(replacement);
  exit = replacement.closed;
  assert.deepEqual(current.access?.(), accessFromProfile('pi', 'read-only'));
  assert.deepEqual(current.options?.().model, next);
  const replacementStart = requests.length;
  await settled(await prompt('explicit replacement', []));
  exactTools(replacementStart, ['workspace_list', 'workspace_read']);
  assert.deepEqual(mcp, []);
  await assert.rejects(lstat(marker), { code: 'ENOENT' });
  await stop();
});
