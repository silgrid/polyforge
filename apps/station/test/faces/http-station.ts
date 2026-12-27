// A station of this process on a free loopback port, for tests that start no agent, and the HTTP client they reach it with.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Adapter } from '@polyforge/session/service';
import type { Config } from '@polyforge/settings/service';
import { later, stop } from '../../../../test/fixtures/teardown.ts';
import { createStation } from '../../src/station.ts';
import { listener } from './files-listeners.ts';

export type Reply = { status: number; statusMessage: string; headers: IncomingHttpHeaders; body: Buffer; text: string };

const noAgent: Adapter = { available: async () => true, async start() { throw new Error('No agent in these tests.'); } };

/** One request to 127.0.0.1:`port`, the whole answer read; `secure` takes the host's self-signed certificate as it comes. */
export function send(port: number, method: string, path: string, headers: OutgoingHttpHeaders, body?: Buffer | string, secure = false): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const options = { host: '127.0.0.1', port, method, path, headers, agent: false as const, rejectUnauthorized: false };
    const req = (secure ? httpsRequest : request)(options, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const all = Buffer.concat(chunks);
        resolve({ status: res.statusCode!, statusMessage: res.statusMessage!, headers: res.headers, body: all, text: all.toString() });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** `send` to `host`'s JSON API: the body goes as JSON, the answer comes parsed ({} when it is not JSON). */
export const jsonApi = (port: number, host?: string, secure = false) => async (method: string, path: string, headers: OutgoingHttpHeaders = {}, body?: unknown) => {
  const data = body === undefined ? undefined : JSON.stringify(body);
  const reply = await send(port, method, path, { ...(host && { host }), ...(data !== undefined && { 'content-type': 'application/json' }), ...headers }, data, secure);
  let parsed: Record<string, any> = {};
  try { parsed = JSON.parse(reply.text); } catch { /* a page, a script or nothing */ }
  return { ...reply, body: parsed, cookies: reply.headers['set-cookie'] ?? [] };
};
export type JsonReply = Awaited<ReturnType<ReturnType<typeof jsonApi>>>;

/** The cookie a login set, as a browser sends it back. */
export const cookieOf = (reply: { headers: IncomingHttpHeaders }) => String(reply.headers['set-cookie']).split(';', 1)[0];

export async function serve(t: TestContext, config: Config, resourceRoots?: { cgroup: string; proc: string }) {
  const served = createStation(config, { pi: noAgent, claude: noAgent }, undefined, undefined, resourceRoots);
  served.server.listen(0, '127.0.0.1');
  let closing: Promise<void> | undefined;
  const close = () => closing ??= served.close();
  later(t, close);
  await once(served.server, 'listening');
  return { served, close, port: (served.server.address() as AddressInfo).port };
}

/** A station whose resource probes read `root`; the result calls its API as a page holding `cookie` does. */
export async function pageApi(t: TestContext, config: Config, root: string) {
  const { port } = await serve(t, config, { proc: join(root, 'proc'), cgroup: join(root, 'cgroup') });
  const call = jsonApi(port, config.origin.host);
  return async (path: string, cookie = '', data?: object) => {
    const { status, body, cookies } = await call(data ? 'POST' : 'GET', path, { origin: 'https://station.test', cookie }, data);
    return { code: status, body, cookie: cookies[0]?.split(';')[0] ?? '' };
  };
}

export async function freePort(): Promise<number> {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  await new Promise(resolve => probe.close(resolve));
  return port;
}

const upstreamScript = fileURLToPath(new URL('./preview-upstream.mjs', import.meta.url));
/** The dev server stand-in, run in `cwd` on `address`; its port once it serves. */
export async function upstream(t: TestContext, cwd: string, address = '127.0.0.1') {
  await mkdir(cwd, { recursive: true });
  const child = spawn(process.execPath, [upstreamScript, address], { cwd, env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, stdio: ['ignore', 'pipe', 'pipe'] });
  later(t, () => stop(child));
  let said = '';
  child.stderr.on('data', chunk => (said += chunk));
  const port = await new Promise<number>((resolve, reject) => {
    child.stdout.on('data', chunk => {
      said += chunk;
      const match = /listening (\d+)/.exec(said);
      if (match) resolve(Number(match[1]));
    });
    child.once('exit', code => reject(new Error(`the upstream exited ${code}: ${said}`)));
  });
  await listener(port, cwd, [upstreamScript, address], address);
  return { port, child };
}
