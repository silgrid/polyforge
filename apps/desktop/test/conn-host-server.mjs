// The page against a real host service, for test/connection-offline.spec.ts (CONN-MSG): the production web build
// (vite.web.config.ts) served by the station itself (station/src/station.ts, PF_STATION_WEB) with a runtime the
// test drives, behind a proxy that can take the network away. Prints `listening <port>` once ready.
// CONN_H2=1: the proxy speaks HTTP/2 over TLS instead (a throwaway self-signed certificate made with openssl; the page's
// origin https://127.0.0.1:<port>, a browser context with ignoreHTTPSErrors), as a host behind Caddy or tailscale serve:
// for test/pool-hint.spec.ts, where the HTTP/1.1 hint must stay away. The network routes (network, cut, lose) are for
// HTTP/1.1 only.
//
// Control routes (never forwarded):
//   POST /__conn/session {name}       a Pi session in the workspace, named; answers {id}
//   POST /__conn/network {offline}    offline: every connection drops and every /api/ request is cut (the page shell still loads)
//   POST /__conn/cut                  drops every connection once (the page's event stream with it)
//   POST /__conn/lose {path}          the next POST to `path` runs on the host, and its answer is dropped
//   POST /__conn/stall {on}           on: every new /api/ request is held unanswered (the page's own timeout ends it); off:
//                                     the held ones go on to the host, late, and requests flow again (a radio fade)
//   POST /__conn/blackhole {on}       on: the network goes silent — every new /api/ request is held and every open event
//                                     stream stops delivering, no error, no close; off: all of it goes on, late
//   POST /__conn/refuse {path, status, error}  the next /api/ request to `path` gets the host's JSON refusal `error`
//   POST /__conn/emit {id, text}      the held turn of session `id` streams `text`
//   POST /__conn/event {id, event}    the held turn of session `id` emits a runtime event as it is (a tool call, say)
//   POST /__conn/settle {id}          the held turn ends with the reply it streamed
//   POST /__conn/update {id, event}   the held turn of session `id` sends `event` (a thinking or call frame, say)
//   POST /__conn/pace {start}         each runtime takes `start` ms to start, as a cold Harness does (0 by default)
//   POST /__conn/ask {id}             the held turn of session `id` asks the owner a yes/no question (until it settles)
//   POST /__conn/flood {id, count}    the held turn of session `id` reports its queue `count` times: the host's journal
//                                     keeps no older event after enough of them, so a watch that lost its stream cannot
//                                     catch up (host.ts journalEvents)
//   POST /__conn/background {id, task} the runtime of session `id`, idle or not, reports background work `task` as it is
//   POST /__conn/prompt {id, text}    session `id` runs prompt `text` as the host's own route takes it (its runtime starts)
//   GET  /__conn/log                  the /api/ requests that reached the host: {method, url, replayed}
//   GET  /__conn/sent?id=             the user messages in the session's history
//   GET  /__conn/history?id=          every message of the session's history: [{role, text}]
// A prompt starting with `hold` is held until /__conn/settle, its reply started as Pi starts one (stamped with its time,
// provider and model, no text yet); any other is answered at once with 「回复：<prompt>」.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { createSecureServer } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'vite';
import { webBuild } from './fixture.mjs';
import { readConfig } from '../../../packages/settings/index.ts';
import { createStation } from '../../station/src/station.ts';
import { createBus } from '@polyforge/events';

const port = Number(process.env.CONN_PORT);
const h2 = process.env.CONN_H2 === '1';
const password = 'conn-fixture-secret';
const root = await mkdtemp(join(tmpdir(), 'pf-conn-host-'));
const workspace = join(root, 'workspace');
await mkdir(workspace);
// The host reads its account's settings and runs its harnesses by itself: here it has a home of its own and no harness,
// whatever the account that runs the tests is signed in to.
process.env.HOME = join(root, 'home');
await mkdir(process.env.HOME);
for (const name of ['CLAUDE_CONFIG_DIR', 'PI_CODING_AGENT_DIR', 'POLYFORGE_DATA_DIR', 'POLYFORGE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'PF_DAEMON_SOCKET']) delete process.env[name];
for (const name of ['PF_STATION_PI', 'PF_STATION_CLAUDE', 'PF_STATION_AGY']) process.env[name] = '/nonexistent/harness';
// The lab (test/mobile-net) runs without Playwright and builds its own; CONN_NOMINIFY=1: readable stacks.
const web = process.env.CLIENT_WEB_BUILD ? await webBuild() : join(root, 'web');
if (!process.env.CLIENT_WEB_BUILD) {
  await build({ configFile: 'vite.web.config.ts', logLevel: 'warn', build: { outDir: web, emptyOutDir: true, minify: process.env.CONN_NOMINIFY !== '1' } });
}

const held = new Map();
// Each live runtime's event sink, by session: background work reports also between turns.
const runtimes = new Map();
const pace = { start: 0 };
const assistant = text => ({ role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', timestamp: Date.now() });
const adapter = {
  available: async () => true,
  async start(input) {
    if (pace.start) await new Promise(resolve => setTimeout(resolve, pace.start));
    runtimes.set(input.id, event => input.onEvent(event));
    return {
      async prompt(text) {
        input.onEvent({ type: 'agent_start' });
        input.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() } });
        if (text.startsWith('hold')) {
          input.onEvent({ type: 'message_start', message: { role: 'assistant', content: [], provider: 'conn-fixture', model: 'conn-model',
            timestamp: Date.now() } });
          held.set(input.id, { emit: event => input.onEvent(event), text: '' });
          return;
        }
        input.onEvent({ type: 'message_end', message: assistant(`回复：${text}`) });
        input.onEvent({ type: 'agent_settled' });
      },
      async abort() { input.onEvent({ type: 'agent_settled', aborted: true }); },
      async answer() { /* no dialogs */ },
      close() {
        held.delete(input.id);
        runtimes.delete(input.id);
        setImmediate(() => input.onExit());
      },
    };
  },
};

// CONN_HOST / CONN_LISTEN: the address the page uses and the one to listen on (test/mobile-net puts the host in a network
// namespace of its own); both loopback by default.
const hostName = process.env.CONN_HOST ?? '127.0.0.1';
const origin = `${h2 ? 'https' : 'http'}://${hostName}:${port}`;
const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_STATE: join(root, 'state'),
  PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(root, 'absent-pf'), PF_STATION_WEB: web });
const station = createStation(config, { pi: adapter, claude: adapter }, undefined, createBus());
await new Promise(resolve => station.server.listen(0, '127.0.0.1', resolve));
const upstream = station.server.address().port;

// The test's own calls to the host, with a login of their own (Host as the page's, which the station checks).
function direct(path, method, value, cookie) {
  return new Promise((resolve, reject) => {
    const payload = value === undefined ? undefined : JSON.stringify(value);
    const req = request({ host: '127.0.0.1', port: upstream, method, path, headers: { host: `${hostName}:${port}`, origin,
      ...(payload !== undefined && { 'content-type': 'application/json' }), ...(cookie && { cookie }) } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ headers: res.headers, json: () => JSON.parse(Buffer.concat(chunks).toString()) }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}
let cookie;
async function host(path, method = 'GET', value) {
  cookie ??= (await direct('/api/web-auth', 'POST', { password })).headers['set-cookie'][0].split(';', 1)[0];
  return direct(path, method, value, cookie);
}

const sockets = new Set();
const log = [];
let offline = false;
let lose;
let stalled = false;
let stalls = [];
// The blackhole: requests held until it ends, and the open event streams' answers, paused.
let silent = false;
let silenced = [];
const streamsOpen = new Set();
let refusal;
// The page's send reaches the runtime a moment after the page shows it.
async function heldTurn(id) {
  for (let i = 0; i < 200 && !held.has(id); i++) await new Promise(resolve => setTimeout(resolve, 25));
  if (!held.has(id)) throw new Error(`no held turn for ${id}`);
  return held.get(id);
}
const answer = (res, status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
async function body(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
}

async function control(req, res, url) {
  const input = req.method === 'POST' ? await body(req) : {};
  switch (url.pathname) {
    case '/__conn/session': {
      const made = (await host('/api/agent/new', 'POST', { type: 'ensure_session', harness: 'pi', cwd: workspace })).json();
      await host(`/api/sessions/${made.sessionId}`, 'PATCH', { name: input.name });
      return answer(res, 200, { id: made.sessionId });
    }
    case '/__conn/network':
      offline = input.offline === true;
      if (offline) for (const socket of sockets) if (socket !== req.socket) socket.destroy();
      return answer(res, 200, { ok: true });
    case '/__conn/cut':
      for (const socket of sockets) if (socket !== req.socket) socket.destroy();
      return answer(res, 200, { ok: true });
    case '/__conn/lose':
      lose = input.path;
      return answer(res, 200, { ok: true });
    case '/__conn/stall':
      stalled = input.on === true;
      if (!stalled) {
        const held = stalls;
        stalls = [];
        for (const go of held) go();
      }
      return answer(res, 200, { ok: true });
    case '/__conn/blackhole':
      silent = input.on === true;
      if (silent) for (const flow of streamsOpen) { flow.reply.unpipe(flow.res); flow.reply.pause(); }
      else {
        for (const flow of streamsOpen) flow.reply.pipe(flow.res);
        const held = silenced;
        silenced = [];
        for (const go of held) go();
      }
      return answer(res, 200, { ok: true });
    case '/__conn/refuse':
      refusal = { path: input.path, status: input.status, error: input.error };
      return answer(res, 200, { ok: true });
    case '/__conn/emit': {
      const turn = await heldTurn(input.id);
      turn.text += input.text;
      turn.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: input.text } });
      return answer(res, 200, { ok: true });
    }
    case '/__conn/update': {
      (await heldTurn(input.id)).emit(input.event);
      return answer(res, 200, { ok: true });
    }
    case '/__conn/pace':
      pace.start = Number(input.start) || 0;
      return answer(res, 200, { ok: true });
    case '/__conn/event': {
      const turn = await heldTurn(input.id);
      turn.emit(input.event);
      return answer(res, 200, { ok: true });
    }
    case '/__conn/ask': {
      const turn = await heldTurn(input.id);
      turn.emit({ type: 'extension_ui_request', id: `ask-${input.id}`, method: 'confirm', title: '继续吗？', message: '确认后继续。' });
      return answer(res, 200, { ok: true });
    }
    case '/__conn/flood': {
      const turn = await heldTurn(input.id);
      for (let i = 0; i < Number(input.count); i++) turn.emit({ type: 'queue_update', steering: [], followUp: [] });
      return answer(res, 200, { ok: true });
    }
    case '/__conn/prompt': {
      await host(`/api/agent/${input.id}`, 'POST', { type: 'prompt', message: input.text });
      return answer(res, 200, { ok: true });
    }
    case '/__conn/background': {
      const emit = runtimes.get(input.id);
      if (!emit) return answer(res, 409, { error: `no runtime for ${input.id}` });
      emit({ type: 'background_task', ...input.task });
      return answer(res, 200, { ok: true });
    }
    case '/__conn/settle': {
      const turn = await heldTurn(input.id);
      held.delete(input.id);
      turn.emit({ type: 'message_end', message: assistant(turn.text) });
      turn.emit({ type: 'agent_settled' });
      return answer(res, 200, { ok: true });
    }
    case '/__conn/log': return answer(res, 200, log);
    case '/__conn/history': {
      const { context } = (await host(`/api/sessions/${url.searchParams.get('id')}?tail=200`)).json();
      return answer(res, 200, context.messages.map(message => ({ role: message.role,
        text: Array.isArray(message.content) ? message.content.map(block => block.text ?? '').join('') : String(message.content ?? '') })));
    }
    case '/__conn/sent': {
      const { context } = (await host(`/api/sessions/${url.searchParams.get('id')}?tail=50`)).json();
      return answer(res, 200, context.messages.filter(message => message.role === 'user')
        .map(message => message.content.map(block => block.text ?? '').join('')));
    }
  }
  answer(res, 404, { error: 'unknown control route' });
}

// HTTP/2 names the host in `:authority` and carries no connection-level headers: the request's go to the station as
// HTTP/1.1 headers, and the station's connection-level ones stay behind.
const hopHeaders = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade']);
const upstreamHeaders = headers => h2
  ? { ...Object.fromEntries(Object.entries(headers).filter(([name]) => !name.startsWith(':'))), host: headers[':authority'] ?? headers.host }
  : headers;
const replyHeaders = headers => h2 ? Object.fromEntries(Object.entries(headers).filter(([name]) => !hopHeaders.has(name))) : headers;

async function tls() {
  const key = join(root, 'proxy-key.pem');
  const cert = join(root, 'proxy-cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', key, '-out', cert,
    '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', `subjectAltName=IP:${hostName}`], { stdio: ['ignore', 'ignore', 'pipe'] });
  return { key: await readFile(key), cert: await readFile(cert), allowHTTP1: true };
}

const proxy = (req, res) => {
  const url = new URL(req.url ?? '/', origin);
  if (url.pathname.startsWith('/__conn/')) {
    control(req, res, url).catch(error => answer(res, 500, { error: String(error?.message ?? error) }));
    return;
  }
  const api = url.pathname.startsWith('/api/');
  if (offline && api) { req.socket.destroy(); return; }
  if (stalled && api) { stalls.push(() => proxy(req, res)); return; }
  if (silent && api) { silenced.push(() => proxy(req, res)); return; }
  if (api && refusal?.path === url.pathname) {
    const { status, error } = refusal;
    refusal = undefined;
    return answer(res, status, { error });
  }
  const dropAnswer = api && req.method === 'POST' && lose === url.pathname;
  if (dropAnswer) lose = undefined;
  let answered;
  const watch = [];
  if (url.pathname.endsWith('/watch')) req.on('data', chunk => watch.push(chunk));
  const forward = request({ host: '127.0.0.1', port: upstream, method: req.method, path: req.url, headers: upstreamHeaders(req.headers) }, reply => {
    answered = reply;
    if (api) log.push({ method: req.method, url: req.url, replayed: reply.headers['idempotent-replayed'] === 'true',
      ...(watch.length && { session: JSON.parse(Buffer.concat(watch).toString()).session }) });
    if (dropAnswer) {
      // The host answered in full; the page never hears it.
      reply.resume();
      reply.on('end', () => req.socket.destroy());
      return;
    }
    res.writeHead(reply.statusCode, replyHeaders(reply.headers));
    reply.pipe(res);
    if ((reply.headers['content-type'] ?? '').startsWith('text/event-stream')) {
      const flow = { reply, res };
      streamsOpen.add(flow);
      res.once('close', () => streamsOpen.delete(flow));
      if (silent) { reply.unpipe(res); reply.pause(); }
    }
  });
  forward.on('error', () => req.socket.destroy());
  // The page went away before its answer ended (a closed tab, a reload, a cut): the host's side closes too, as behind a
  // real proxy, so the host's count of a login's event streams (the HTTP/1.1 hint's) drops with it.
  res.once('close', () => { if (!res.writableEnded && !answered?.complete) forward.destroy(); });
  req.pipe(forward);
};
const server = h2 ? createSecureServer(await tls(), proxy) : createServer(proxy);
server.on('connection', socket => {
  sockets.add(socket);
  socket.on('close', () => sockets.delete(socket));
});
server.listen(port, process.env.CONN_LISTEN ?? '127.0.0.1', () => console.log(`listening ${port}`));
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    server.closeAllConnections?.();
    for (const socket of sockets) socket.destroy();
    server.close();
    await station.close();
    await rm(root, { recursive: true, force: true });
    process.exit(0);
  });
}
