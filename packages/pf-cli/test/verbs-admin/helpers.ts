// helpers.ts — the admin verbs' test bench (polyforge#286 dev.29 C3): an
// in-process pf run (Go's runPf/runDelete/runProjects: the whole CLI with an
// explicit stdin) against a fake station on a unix socket — GET /profiles
// answers an empty index (the default Cell), /aihub/<path> goes to the
// test's AIHub handler with the /aihub prefix stripped, as Go's
// viaCellProxy does for newFakeAihub.

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from '../../src/kernel/index.ts';
import { assertIsolated } from '../isolation.ts';

/** A string sink (a Writer). */
export class Sink {
  chunks: Buffer[] = [];
  write(c: string | Uint8Array): boolean {
    this.chunks.push(typeof c === 'string' ? Buffer.from(c, 'utf8') : Buffer.from(c));
    return true;
  }
  text(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

/** One request the fake AIHub saw (path without the /aihub prefix, query included). */
export interface HubReq {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** The fake AIHub's answer. */
export interface HubAnswer {
  status?: number;
  body: string;
}

export type HubHandler = (req: HubReq) => HubAnswer | Promise<HubAnswer>;

/** A fake station: the socket path, the AIHub requests it relayed, and its close. */
export interface FakeStation {
  socket: string;
  /** every /aihub request, in arrival order */
  hub: HubReq[];
  /** every GET /profiles */
  profiles: number;
  close(): Promise<void>;
}

/** Starts a fake station whose /aihub face is handler (Go: newFakeAihub behind viaCellProxy). */
export async function fakeStation(handler: HubHandler): Promise<FakeStation> {
  const dir = mkdtempSync(join(tmpdir(), 'c3-st-'));
  const socket = join(dir, 'polyforge.sock');
  const st: FakeStation = {
    socket,
    hub: [],
    profiles: 0,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void (async () => {
        const url = req.url ?? '';
        if (req.method === 'GET' && url === '/profiles') {
          st.profiles++;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"profiles":[],"index":[]}');
          return;
        }
        if (!url.startsWith('/aihub/')) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end('{"code":"DAEMON-404","detail":"no such route"}');
          return;
        }
        const r: HubReq = { method: req.method ?? '', path: url.slice('/aihub'.length), headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
        st.hub.push(r);
        const a = await handler(r);
        res.writeHead(a.status ?? 200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(a.body);
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  return st;
}

/** The stdin of an in-process run: bytes only (no fd — never a terminal unless the seam says so). */
export interface RunOpts {
  stdin?: string;
  cwd?: string;
}

/** One in-process pf run with env as the whole environment (process.env is swapped for the run — pf-core's config reads it). */
export async function runPf(argv: string[], env: Record<string, string>, opts: RunOpts = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const home = mkdtempSync(join(tmpdir(), 'c3-home-'));
  const xdg = mkdtempSync(join(tmpdir(), 'c3-xdg-'));
  const full: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: home, XDG_CONFIG_HOME: xdg, POLYFORGE_DATA_DIR: join(home, 'data'), ...env };
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) delete process.env[k];
  Object.assign(process.env, full);
  const out = new Sink();
  const err = new Sink();
  const input = Buffer.from(opts.stdin ?? '');
  try {
    assertIsolated(full, 'verbs-admin/helpers.ts runPf');
    const code = await run(argv, { stdin: { readAll: () => input }, stdout: out, stderr: err, env: full, cwd: opts.cwd ?? home });
    return { code, stdout: out.text(), stderr: err.text() };
  } finally {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, saved);
    rmSync(home, { recursive: true, force: true });
    rmSync(xdg, { recursive: true, force: true });
  }
}

/** A run against st (PF_DAEMON_SOCKET = its socket). */
export function runAt(st: FakeStation, argv: string[], opts: RunOpts & { env?: Record<string, string> } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return runPf(argv, { PF_DAEMON_SOCKET: st.socket, ...(opts.env ?? {}) }, opts);
}
