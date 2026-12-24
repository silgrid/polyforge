// bench.ts — the bench of the `pf workflows` child-process tests: a fake station on a unix socket (GET /status names
// the two lane directories and the station's version, GET /profiles an empty index, every /aihub/<path> a 404 the test
// can read back), and pf run as a child process (node --conditions=source over src/main.ts) whose environment is a temp
// HOME/XDG/data dir and the station's socket only — never the test process's own.

import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const CHILD = join(here, 'pf-child.ts');

/** A fake station: its built-in and custom lane directories, socket, the AIHub paths pf asked for, a scratch dir, and its close. */
export interface Bench {
  root: string;
  custom: string;
  socket: string;
  hub: string[];
  /** a scratch directory of the test (removed by close) */
  dir: string;
  close(): Promise<void>;
}

/** startBench: a fake station whose built-in lanes are <dir>/workflows (only its _shared/ exists) and custom ones <dir>/custom-workflows (absent). */
export async function startBench(): Promise<Bench> {
  const dir = mkdtempSync(join(tmpdir(), 'pf-wfcli-'));
  const root = join(dir, 'workflows');
  mkdirSync(join(root, '_shared'), { recursive: true });
  const custom = join(dir, 'custom-workflows');
  const socket = join(dir, 'polyforge.sock');
  const b: Bench = {
    root, custom, socket, hub: [], dir,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    req.on('end', () => {
      const url = req.url ?? '';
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

/** One pf run: exit code, stdout, stderr. */
export interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * pf: one child pf over the bench. Its whole environment: PATH, a temp HOME, XDG_CONFIG_HOME (a config.toml naming no
 * real AIHub), XDG_DATA_HOME, POLYFORGE_DATA_DIR, TMPDIR and PF_DAEMON_SOCKET = the bench's socket, plus env.
 */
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
