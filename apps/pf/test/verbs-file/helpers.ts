// helpers.ts — the `pf file` tests' fixtures: an
// in-process pf run (Go's runPf with a stdin), a fake station on a unix
// socket recording every request, a scratch Host config mapping the project
// "polyforge", and the develop lane of the Go carrier tests.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configFile } from '@polyforge/settings';
import { run } from '../../src/kernel/index.ts';
import { assertIsolated } from '../isolation.ts';

/** A string sink (a Writer). */
class Sink {
  chunks: Buffer[] = [];
  write(c: string | Uint8Array): boolean {
    this.chunks.push(typeof c === 'string' ? Buffer.from(c, 'utf8') : Buffer.from(c));
    return true;
  }
  text(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

/** One in-process pf run; env is the whole environment (process.env is swapped for the run: settings config reads it). */
export async function runPf(argv: string[], env: Record<string, string>, opts: { stdin?: string; cwd?: string; now?: () => Date } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const home = mkdtempSync(join(tmpdir(), 'c1-home-'));
  const full: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: home, ...env };
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) delete process.env[k];
  Object.assign(process.env, full);
  const out = new Sink();
  const err = new Sink();
  const input = Buffer.from(opts.stdin ?? '');
  try {
    assertIsolated(full, 'verbs-file/helpers.ts runPf');
    const code = await run(argv, { stdin: { readAll: () => input }, stdout: out, stderr: err, env: full, cwd: opts.cwd ?? process.cwd(), now: opts.now });
    return { code, stdout: out.text(), stderr: err.text() };
  } finally {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, saved);
    rmSync(home, { recursive: true, force: true });
  }
}

/** One request the fake station received. */
export interface Seen {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** An answer: status and body (JSON text). */
export type Answer = { status: number; body: string };

/** A fake station: route "METHOD /path" → answer (a function for a computed one); anything else 404. */
export interface Station {
  socket: string;
  seen: Seen[];
  close(): Promise<void>;
}

/** Starts a fake station on a fresh unix socket under dir. */
export async function startStation(dir: string, routes: Record<string, Answer | ((s: Seen) => Answer | Promise<Answer>)>): Promise<Station> {
  const socket = join(dir, 'station.sock');
  const seen: Seen[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      const s: Seen = { method: req.method ?? '', path: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
      seen.push(s);
      const route = routes[`${s.method} ${s.path}`];
      const a = typeof route === 'function' ? await route(s) : (route ?? { status: 404, body: '404 page not found\n' });
      res.writeHead(a.status, { 'Content-Type': 'application/json' });
      res.end(a.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  return {
    socket,
    seen,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export async function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'c1-file-'));
  const ws = join(dir, 'ws');
  mkdirSync(ws, { recursive: true });
  const xdg = join(dir, 'xdg');
  mkdirSync(join(xdg, 'polyforge'), { recursive: true });
  const file = configFile(join(xdg, 'polyforge', 'config.toml'));
  const hub = { hub: 'default' };
  const section = { workspace: ws };
  await file.update(hub, { server: 'http://mapping-config.invalid:1' }, file.read(hub));
  await file.update(section, { name: 'ws', project: { polyforge: hub } }, file.read(section));
  return { dir, ws, file, env: { XDG_CONFIG_HOME: xdg }, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** The develop lane of the Go carrier tests (workflowtest.WriteLaneUnchecked) under root; answers root. */
export function writeDevelopLane(root: string): string {
  const steps = ['build', 'review', 'sync', 'verification', 'publish', 'merge'];
  const lane = join(root, 'develop');
  mkdirSync(join(lane, 'steps'), { recursive: true });
  writeFileSync(join(lane, 'LANE.md'), `---\nformat: 1\nlane: develop\nsummary: test lane develop\nsteps:\n${steps.map((s) => `  - { id: ${s}, run: session, brief: steps/${s}.md }\n`).join('')}---\n`);
  for (const s of steps) writeFileSync(join(lane, 'steps', `${s}.md`), `---\nname: ${s}\ndescription: test definition ${s}\n---\n\nRun ${s}.\n`);
  return root;
}

/** The Go tests' canned work item answer (cannedWI). */
export const cannedWI = JSON.stringify({
  id: 'wi_abc', slug: 'pf-42', seq: 42, project: 'polyforge', goal: 'the goal', status: 'ready', priority: 'normal', labels: ['a'],
  reporter: 'usr_1', created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z',
});

/** The empty effective index (a station mapping no workspace). */
export const noIndex: Answer = { status: 200, body: '{"profiles":[],"index":[]}' };
