// carries: v0.3.0/client/src/shared/**
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { setTimeout as delay } from 'node:timers/promises';
import { PiWeb, httpsOrigin } from '../src/shared/pi-web.ts';
import { Workstation } from '../src/shared/workstation.ts';

const legacy = resolve(process.env.PI_WEB_TEST_COPY ?? '.cache/legacy');
const scratchRoot = resolve(process.env.CLIENT_SESSION_SCRATCH ?? '.cache');
await mkdir(scratchRoot, { recursive: true });
const scratch = await mkdtemp(join(scratchRoot, 'legacy-test-'));
const project = join(scratch, 'project');
// The workstation's start precondition (workstation/service/station-preflight.ts): HOME lies inside PF_STATION_STATE
// and neither PI_CODING_AGENT_DIR nor CLAUDE_CONFIG_DIR is set, so Pi and Claude use their default ~/.pi/agent and ~/.claude.
const state = join(scratch, 'state');
const home = join(state, 'home');
const agentDir = join(home, '.pi', 'agent');
const bin = join(scratch, 'bin');
const configDir = join(home, '.claude');
for (const dir of [project, agentDir, bin, configDir]) await mkdir(dir, { recursive: true });
await copyFile(join(legacy, 'e2e/claude-stub/claude.mjs'), join(bin, 'claude'));
await chmod(join(bin, 'claude'), 0o755);
await writeFile(join(project, 'probe.txt'), 'Local fixture\n');
const extensions = join(agentDir, 'extensions');
await mkdir(extensions);
await writeFile(join(extensions, 'desktop-session.ts'), `export default function (pi) {
  pi.registerCommand('desktop-session-test', { handler: async (_args, ctx) => {
    const confirmed = await ctx.ui.confirm('Pi fixture confirmation', 'Continue?', { timeout: 20_000 });
    if (confirmed) await ctx.ui.input('Pi fixture input');
  } });
}\n`);

const model = createServer(async (req, res) => {
  const requestBody = JSON.parse((await Array.fromAsync(req)).join(''));
  const latestContent = requestBody.messages?.findLast(message => message.role === 'user')?.content;
  const hold = 'Hold for Pi stop';
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id: 'local', object: 'chat.completion.chunk', created: 0, model: 'local-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  if (latestContent === hold || (Array.isArray(latestContent) && latestContent.some(block => block.text === hold))) {
    res.write(chunk({ role: 'assistant', content: 'Pi reply waiting.' }));
    return;
  }
  res.write(chunk({ role: 'assistant', content: 'Offline Pi reply.' }));
  res.end(chunk({}, 'stop') + 'data: [DONE]\n\n');
}).listen(0, '127.0.0.1');
await once(model, 'listening');
await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: { local: {
  baseUrl: `http://127.0.0.1:${model.address().port}/v1`, api: 'openai-completions', apiKey: 'local-only',
  models: [{ id: 'local-model', name: 'Local provider', contextWindow: 32000, maxTokens: 1000 }],
} } }));
await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'local', defaultModel: 'local-model' }));
const keyPath = join(scratch, 'key.pem');
const certPath = join(scratch, 'cert.pem');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
  '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', keyPath, '-out', certPath], { stdio: 'ignore' });
const cert = await readFile(certPath, 'utf8');
setDefaultCACertificates([...getCACertificates('default'), cert]);

const listener = createServer().listen(0, '127.0.0.1');
await once(listener, 'listening');
const port = listener.address().port;
await new Promise(resolve => listener.close(resolve));
const processGroup = process.platform !== 'win32';
const server = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'dev', '--hostname', '127.0.0.1', '--port', String(port)], {
  cwd: legacy,
  detached: processGroup,
  env: {
    PATH: `${bin}:${process.env.PATH}`, PF_STATION_STATE: state, HOME: home, XDG_CONFIG_HOME: scratch, XDG_CACHE_HOME: scratch,
    TMPDIR: scratch, NEXT_TELEMETRY_DISABLED: '1', PI_WEB_ALLOWED_ROOT_PREFIXES: scratch,
    PI_WEB_PASSWORD: 'legacy-local-test', PI_E2E_CLAUDE_STUB_LOG: join(scratch, 'claude.log'),
    PI_E2E_CLAUDE_INITIALIZE_FIXTURE: join(legacy, 'lib/__fixtures__/claude-2.1.322/initialize'),
    E2E_BACKEND_VERSION: '0.3.0-client',
  },
  stdio: 'inherit',
});
const proxy = createHttpsServer({ key: await readFile(keyPath), cert }, (req, res) => {
  const upstream = request({ hostname: '127.0.0.1', port, method: req.method, path: req.url,
    headers: { ...req.headers, 'x-forwarded-proto': 'https' } }, response => {
    res.writeHead(response.statusCode, response.headers);
    response.pipe(res);
  });
  upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
  res.once('close', () => upstream.destroy());
  req.pipe(upstream);
}).listen(0, '127.0.0.1');
await once(proxy, 'listening');
const address = `https://127.0.0.1:${proxy.address().port}`;
const events = [];
const ws = new Workstation(value => new PiWeb(httpsOrigin(value)), event => events.push(event));
const first = async (check, timeout = 45_000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await delay(100);
  }
  throw new Error('Timed out waiting for workstation state');
};
async function call(action, input) {
  const response = await ws.call(action, input);
  assert.equal(response.ok, true, `${action}: ${response.error}`);
  return response.value;
}

try {
  await first(async () => {
    try { return (await fetch(`${address}/api/web-auth`, { signal: AbortSignal.timeout(2000) })).ok; } catch { return false; }
  }, 60_000);
  const { key, claude } = await call('connect', { address, auth: 'cookie', password: 'legacy-local-test' });
  assert.equal(claude, 'available');
  for (const harness of ['pi', 'claude']) {
    const { id } = await call('create', { key, harness, cwd: project });
    const address = { key, id };
    let watch = `offline-${harness}`;
    async function open() {
      await call('watch', { ...address, watch });
      await first(() => events.find(item => item.watch === watch && item.event.type === 'connected'));
    }
    const send = text => call('send', { ...address, watch, text });
    const idle = () => first(async () => !(await call('status', address)).running);
    const nextDialog = async (after, method) => (await first(() => events.slice(after)
      .find(item => item.watch === watch && item.event.type === 'dialog' && (!method || item.event.dialog.method === method)), 12_000)).event.dialog;
    const answer = (dialog, value) => call('answer', { ...address, watch, requestId: dialog.id, answer: value });

    await call('history', address);
    await open();
    await send(`Offline smoke for ${harness}`);
    await first(() => events.find(item => item.watch === `offline-${harness}` && item.event.type === 'delta'));
    const expected = harness === 'pi' ? 'Offline Pi reply.' : 'E2E final reply to Offline smoke for claude';
    await first(async () => (await call('history', { key, id })).messages.some(item => item.text.includes(expected)));
    assert.ok((await call('list', { key })).sessions.some(item => item.id === id && item.harness === harness));
    console.log(`PASS: real Pi Web ${harness} create, send, SSE, persisted history and list`);
    await idle();
    if (harness === 'pi') {
      const start = events.length;
      // Pi keeps an extension command's prompt HTTP request open while its UI waits.
      await Promise.all([
        send('/desktop-session-test'),
        (async () => {
          const ask = await nextDialog(start, 'confirm');
          await answer(ask, { confirmed: true });
          const input = await nextDialog(start, 'input');
          await answer(input, { value: 'local only' });
        })(),
      ]);
      await idle();
      const after = events.length;
      await send('Hold for Pi stop');
      await first(() => events.slice(after).find(item => item.event.type === 'delta' && item.event.text.includes('Pi reply waiting')));
    } else {
      const start = events.length;
      await send('ask: test answer');
      const ask = await nextDialog(start);
      assert.equal(ask.method, 'select');
      await call('unwatch', { key, watch });
      watch = `offline-${harness}-reconnected`;
      const replayStart = events.length;
      await open();
      const replay = await nextDialog(replayStart);
      assert.equal(replay.id, ask.id);
      const value = replay.options.find(option => option.includes('红色'));
      assert.ok(value);
      await answer(replay, { value });
      await first(async () => (await call('history', address)).messages.some(item => item.text === 'E2E allowed: ask: test answer'));
      await idle();
      const beforeStop = events.length;
      await send('ask: test stop');
      await nextDialog(beforeStop);
    }
    console.log(`PASS: local Pi Web ${harness} native dialog answer`);

    assert.equal(await call('stop', address), 'requested');
    await idle();
    assert.equal(await call('stop', address), 'idle');
    await call('unwatch', { key, watch });
    watch = `offline-${harness}-resumed`;
    await open();
    assert.ok((await call('history', address)).messages.some(item => item.text.includes(expected)));
    await send(`Offline resumed ${harness}`);
    await first(async () => (await call('history', address)).messages.some(item => item.text === `Offline resumed ${harness}`));
    await idle();
    console.log(`PASS: local Pi Web ${harness} abort, idle stop and explicit resume with same history`);

    if (harness === 'pi') {
      for (let index = 0; index < 26; index++) {
        await send(`Offline history page ${index}`);
        await idle();
      }
      const tail = await call('history', address);
      assert.equal(tail.hasMore, true);
      assert.ok(tail.before);
      const page = await call('history', { ...address, before: tail.before });
      assert.ok(page.messages.some(item => item.text === 'Offline smoke for pi'));
      assert.ok(page.messages.every(item => !tail.messages.some(tailItem => tailItem.entryId === item.entryId)));
      console.log('PASS: local Pi Web Pi transcript pages by native cursor');
    }
    await call('unwatch', { key, watch });
  }
  // Both harnesses kept their native state in the default directories under HOME.
  assert.ok((await readdir(join(configDir, 'projects'))).length > 0);
  assert.ok((await readdir(join(agentDir, 'sessions'))).length > 0);
  console.log('PASS: Pi and Claude state under $HOME/.pi/agent and $HOME/.claude');
  await call('disconnect', null);
  const basic = await call('connect', { address, auth: 'basic', password: 'legacy-local-test' });
  assert.ok(basic.list.sessions.length >= 2);
  console.log('PASS: real Pi Web HTTPS Cookie and Basic');
} catch (error) {
  console.error('Last projected events:', events.slice(-8));
  throw error;
} finally {
  ws.close();
  for (const http of [proxy, model]) { http.closeAllConnections(); http.close(); }
  if (server.exitCode === null && server.signalCode === null) {
    const exited = once(server, 'exit');
    if (processGroup) process.kill(-server.pid, 'SIGTERM');
    else server.kill('SIGTERM');
    await exited;
  }
}
