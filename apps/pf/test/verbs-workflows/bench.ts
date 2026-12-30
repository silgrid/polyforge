import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const CHILD = join(here, 'pf-child.ts');

export interface Bench {
  root: string;
  custom: string;
  socket: string;
  hub: string[];
  answers: Record<string, unknown>;
  calls: { at: string; headers: Record<string, unknown>; body?: unknown }[];
  dir: string;
  close(): Promise<void>;
}

export async function startBench(): Promise<Bench> {
  const dir = mkdtempSync(join(tmpdir(), 'pf-wfcli-'));
  const root = join(dir, 'workflows');
  mkdirSync(join(root, '_shared'), { recursive: true });
  const custom = join(dir, 'custom-workflows');
  const socket = join(dir, 'polyforge.sock');
  const b: Bench = {
    root, custom, socket, hub: [], answers: {}, calls: [], dir,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      const url = req.url ?? '', at = `${req.method} ${url}`;
      if (at in b.answers) {
        b.calls.push({ at, headers: req.headers, ...(body && { body: JSON.parse(body) }) });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(b.answers[at]));
        return;
      }
      if (req.method === 'GET' && url === '/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jobs: [], machine_id: 'm', version: 'v0.3.0-test', workflows_dir: root, custom_workflows_dir: custom }));
        return;
      }
      if (req.method === 'GET' && url === '/profiles') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"profiles":[],"index":[]}');
        return;
      }
      if (url.startsWith('/aihub/')) b.hub.push(`${req.method} ${url.slice('/aihub'.length)}`);
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 page not found\n');
    });
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  return b;
}

export interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

export function pf(b: Bench, argv: string[], opts: { env?: Record<string, string>; cwd?: string } = {}): Promise<Ran> {
  const home = join(b.dir, 'home');
  const xdg = join(b.dir, 'xdg');
  mkdirSync(join(xdg, 'polyforge'), { recursive: true });
  writeFileSync(join(xdg, 'polyforge', 'config.toml'), '[hub.default]\nserver = "http://hub.invalid:1"\nuser_id = "usr_owner"\n');
  for (const d of ['home', 'data', 'pfdata', 'tmp']) mkdirSync(join(b.dir, d), { recursive: true });
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '', HOME: home, XDG_CONFIG_HOME: xdg, XDG_DATA_HOME: join(b.dir, 'data'), POLYFORGE_DATA_DIR: join(b.dir, 'pfdata'),
    TMPDIR: join(b.dir, 'tmp'), PF_DAEMON_SOCKET: b.socket, ...(opts.env ?? {}),
  };
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--conditions=source', CHILD, ...argv], { cwd: opts.cwd ?? home, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    p.stdout.on('data', (c: Buffer) => out.push(c));
    p.stderr.on('data', (c: Buffer) => err.push(c));
    p.on('error', reject);
    p.on('close', (code) => resolve({ code: code ?? -1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }));
  });
}
