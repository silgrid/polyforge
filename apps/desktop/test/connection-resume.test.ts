// carries: packages/ui/src/session/connection/index.ts packages/ui/src/kit/browser/page-stream.ts packages/ui/src/kit/requests/page-transport.ts, packages/contract/src/wire/client/page-client.ts apps/station/src/event-stream.ts packages/session/src/host.ts apps/station/src/request-ids.ts
// The page's connection to a real host service through a proxy that can cut it: a watch that lost its stream catches up
// with exactly the events it missed, and a send whose answer was lost after the host ran it goes again with its request
// ID without a second message.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Adapter } from '@polyforge/session/service';
import { readConfig } from '@polyforge/settings/service';
import { createStation } from '../../station/src/station.ts';
import type { EventPacket } from '@polyforge/contract';
import { PageTransport } from '@polyforge/ui/kit/requests';
import { Workstation } from '@polyforge/ui/session/connection';

const password = 'connection-resume-fixture';

/** Prompts settle at once, except `hold`, whose turn streams what the test emits until it settles it. */
function heldTurns() {
  const turn: { emit?: (event: Record<string, unknown>) => void } = {};
  const adapter: Adapter = {
    available: async () => true,
    async start(input) {
      return {
        async prompt(text: string) {
          input.onEvent({ type: 'agent_start' });
          input.onEvent({ type: 'message_end', message: { role: 'user', content: text } });
          if (text === 'hold') turn.emit = event => input.onEvent(event);
          else input.onEvent({ type: 'agent_settled' });
        },
        async abort() { input.onEvent({ type: 'agent_settled', aborted: true }); },
        async answer() { /* no dialogs */ },
        close() { /* nothing to release */ },
      };
    },
  };
  return { adapter, turn };
}

/** A proxy in front of the station: `cut` drops every connection; `loseAnswer` lets the next matching request run, then drops its answer. */
async function cuttingProxy(t: TestContext, upstream: () => number) {
  const sockets = new Set<Socket>();
  const log: { method: string; url: string; replayed: boolean }[] = [];
  let lose: ((req: IncomingMessage) => boolean) | undefined;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const dropAnswer = lose?.(req) === true;
    if (dropAnswer) lose = undefined;
    const forward = request({ host: '127.0.0.1', port: upstream(), method: req.method, path: req.url, headers: req.headers, agent: false }, answer => {
      log.push({ method: req.method!, url: req.url!, replayed: answer.headers['idempotent-replayed'] === 'true' });
      if (dropAnswer) {
        // The host answered in full; the page never hears it.
        answer.resume();
        answer.on('end', () => req.socket.destroy());
        return;
      }
      // An idle kept-alive connection that `cut` closed could still take the page's next request, which then got no answer.
      const streaming = String(answer.headers['content-type'] ?? '').startsWith('text/event-stream');
      res.writeHead(answer.statusCode!, streaming ? answer.headers : { ...answer.headers, connection: 'close' });
      res.on('close', () => { if (!res.writableEnded) forward.destroy(); });
      answer.pipe(res);
    });
    forward.on('error', () => req.socket.destroy());
    req.pipe(forward);
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return {
    port: (server.address() as { port: number }).port,
    log,
    cut() { for (const socket of sockets) socket.destroy(); },
    loseAnswer(match: (req: IncomingMessage) => boolean) { lose = match; },
  };
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'connection-resume-'));
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  const { adapter, turn } = heldTurns();
  let stationPort = 0;
  const proxy = await cuttingProxy(t, () => stationPort);
  // The page reaches the station through the proxy: the station's origin is the proxy's.
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: `http://127.0.0.1:${proxy.port}`,
    PF_STATION_STATE: join(root, 'state'), PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(root, 'absent-pf') });
  const station = createStation(config, { pi: adapter, claude: adapter });
  await new Promise<void>(resolve => station.server.listen(0, '127.0.0.1', resolve));
  stationPort = (station.server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${proxy.port}`;
  const packets: EventPacket[] = [];
  const ws = new Workstation(address => new PageTransport(address, false), packet => packets.push(packet));
  t.after(async () => {
    ws.close();
    await station.close();
    await rm(root, { recursive: true, force: true });
  });

  // A session made before the page connects, so its list holds it.
  const login = await fetch(`${origin}/api/web-auth`, { method: 'POST', headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ password }) });
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0];
  const made = await fetch(`${origin}/api/agent/new`, { method: 'POST', headers: { 'content-type': 'application/json', origin, cookie },
    body: JSON.stringify({ type: 'ensure_session', harness: 'pi', cwd: workspace }) });
  const { sessionId: id } = await made.json() as { sessionId: string };
  const connected = await ws.call('connect', { address: origin, auth: 'cookie', password });
  assert.ok(connected.ok, JSON.stringify(connected));
  const key = (connected.value as { key: string }).key;

  /** The view's packets from `from` on, once `until` accepts the newest; the station, the proxy and the page share this process. */
  async function packetsUntil(from: number, until: (packet: EventPacket) => boolean) {
    for (const deadline = Date.now() + 10_000; Date.now() < deadline;) {
      const seen = packets.slice(from);
      if (seen.some(until)) return seen;
      await delay(10);
    }
    assert.fail(`no matching packet in ${JSON.stringify(packets.slice(from))}`);
  }
  async function userMessages() {
    const response = await fetch(`${origin}/api/sessions/${id}?tail=50`, { headers: { cookie } });
    const { context } = await response.json() as { context: { messages: { role: string; content: unknown }[] } };
    return context.messages.filter(message => message.role === 'user').map(message => typeof message.content === 'string'
      ? message.content : (message.content as { text?: string }[]).map(block => block.text ?? '').join(''));
  }
  return { ws, key, id, turn, proxy, packets, packetsUntil, userMessages };
}

const delta = (text: string) => ({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text } });
const texts = (packets: EventPacket[]) => packets.flatMap(({ event }) => event.type === 'delta' ? [event.text] : []);

test('a watch whose stream was cut mid-reply catches up with exactly what it missed, then follows the live reply', async t => {
  const f = await fixture(t);
  const view = { key: f.key, id: f.id, watch: 'view' };
  assert.deepEqual(await f.ws.call('watch', view), { ok: true, value: undefined });
  await f.packetsUntil(0, packet => packet.event.type === 'connected');
  assert.deepEqual(await f.ws.call('send', { ...view, text: 'hold', requestId: 'hold-1' }), { ok: true, value: undefined });
  await f.packetsUntil(0, packet => packet.event.type === 'message');
  f.turn.emit!(delta('a'));
  await f.packetsUntil(0, packet => packet.event.type === 'delta');

  f.proxy.cut();
  const lostAt = f.packets.length;
  await f.packetsUntil(lostAt, packet => packet.event.type === 'lost');
  // The reply goes on while the page is away.
  f.turn.emit!(delta('b'));
  f.turn.emit!(delta('c'));
  const reads = f.proxy.log.length;

  const resumedAt = f.packets.length;
  assert.deepEqual(await f.ws.call('watch', { ...view, resume: true }), { ok: true, value: undefined });
  await f.packetsUntil(resumedAt, packet => packet.event.type === 'delta' && packet.event.text === 'c');
  f.turn.emit!(delta('d'));
  f.turn.emit!({ type: 'agent_settled' });
  const after = await f.packetsUntil(resumedAt, packet => packet.event.type === 'settled');
  assert.deepEqual(after[0], { watch: 'view', event: { type: 'connected', running: true, resumed: true, resumable: true } });
  assert.deepEqual(texts(f.packets), ['a', 'b', 'c', 'd'], 'every delta once, in order');
  assert.ok(!after.some(packet => packet.event.type === 'lost'));
  // Catching up read no history: only the new stream and its watch went to the host.
  assert.deepEqual(f.proxy.log.slice(reads).map(row => `${row.method} ${row.url.replace(/[a-f0-9-]{36}/g, '<id>')}`).filter(row => !row.includes('/lease')),
    ['GET /api/stream', 'POST /api/stream/<id>/watch']);
});

test('a send whose answer was lost after the host ran it is AnswerLost; sent again with its request ID it runs once', async t => {
  const f = await fixture(t);
  const view = { key: f.key, id: f.id, watch: 'view' };
  await f.ws.call('watch', view);
  await f.packetsUntil(0, packet => packet.event.type === 'connected');
  f.proxy.loseAnswer(req => req.method === 'POST' && req.url === `/api/agent/${f.id}`);
  const lost = await f.ws.call('send', { ...view, text: 'only once', requestId: 'send-1' });
  assert.ok(!lost.ok && lost.outcome === 'unknown' && lost.answerLost, JSON.stringify(lost));
  assert.deepEqual(await f.userMessages(), ['only once'], 'the host ran it');
  // The page saw its stream drop too (the proxy cut that connection); it watches again, then sends again.
  if (f.packets.at(-1)?.event.type === 'lost') {
    await f.ws.call('watch', { ...view, resume: true });
    await f.packetsUntil(0, packet => packet.event.type === 'connected' && packet !== f.packets[0]);
  }
  assert.deepEqual(await f.ws.call('send', { ...view, text: 'only once', requestId: 'send-1', retry: true }), { ok: true, value: undefined });
  assert.deepEqual(f.proxy.log.filter(row => row.method === 'POST' && row.url === `/api/agent/${f.id}`).map(row => row.replayed), [false, true]);
  assert.deepEqual(await f.userMessages(), ['only once']);
});
