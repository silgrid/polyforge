import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configFile } from '@polyforge/settings';
import { run, type Command } from '../src/kernel/index.ts';
import { assertIsolated } from './isolation.ts';

export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

export const inSession = { PF_STATION_SESSION: '0f0e0d0c-0b0a-4908-8706-050403020100' };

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

export async function runPf(argv: string[], env: Record<string, string>, opts: { stdin?: string | Buffer; cwd?: string; now?: () => Date; commands?: readonly Command[] } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const root = mkdtempSync(join(tmpdir(), 'pf-run-'));
  const home = join(root, 'home');
  mkdirSync(home);
  const full: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: home, XDG_CONFIG_HOME: join(root, 'xdg'), POLYFORGE_DATA_DIR: join(root, 'data'), ...env };
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) delete process.env[k];
  Object.assign(process.env, full);
  const out = new Sink();
  const err = new Sink();
  const input = Buffer.from(opts.stdin ?? '');
  try {
    assertIsolated(full, 'helpers.ts runPf');
    const code = await run(argv, { stdin: { readAll: () => input }, stdout: out, stderr: err, env: full, cwd: opts.cwd ?? home, now: opts.now }, { commands: opts.commands });
    return { code, stdout: out.text(), stderr: err.text() };
  } finally {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, saved);
    rmSync(root, { recursive: true, force: true });
  }
}

export interface Seen {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  body: string;
}

export interface Answer {
  status?: number;
  body: string;
}

type Handler = (req: Seen) => Answer | Promise<Answer>;

export interface FakeStation {
  socket: string;
  seen: Seen[];
  close(): Promise<void>;
}

export interface TakenRequest {
  method: string;
  path: string;
  body?: unknown;
  profile?: string;
}

export function takeRequests(st: FakeStation, opts: { profile?: boolean } = {}): TakenRequest[] {
  return st.seen.splice(0).map((s) => {
    const req: TakenRequest = { method: s.method, path: s.path };
    if (s.body !== '') {
      try {
        req.body = JSON.parse(s.body);
      } catch {
        req.body = s.body;
      }
    }
    if (opts.profile) {
      const p = s.headers['x-pf-profile'];
      if (typeof p === 'string') req.profile = p;
    }
    return req;
  });
}

export async function fakeStation(answers: Handler | Record<string, Answer | Handler>): Promise<FakeStation> {
  const dir = mkdtempSync(join(tmpdir(), 'pf-st-'));
  const socket = join(dir, 'polyforge.sock');
  const seen: Seen[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const s: Seen = { method: req.method ?? '', path: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
    seen.push(s);
    const answer = typeof answers === 'function' ? answers : answers[`${s.method} ${s.path}`] ?? { status: 404, body: '404 page not found\n' };
    const a = typeof answer === 'function' ? await answer(s) : answer;
    res.writeHead(a.status ?? 200, { 'Content-Type': 'application/json' });
    res.end(a.body);
  });
  await new Promise<void>((ok) => server.listen(socket, ok));
  return {
    socket,
    seen,
    async close() {
      await new Promise<void>((ok) => server.close(() => ok()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export const noIndex: Answer = { body: '{"profiles":[],"index":[]}' };

export async function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'pf-ws-'));
  const ws = join(dir, 'ws');
  const xdg = join(dir, 'xdg');
  for (const d of [ws, join(xdg, 'polyforge')]) mkdirSync(d, { recursive: true });
  const file = configFile(join(xdg, 'polyforge', 'config.toml'));
  const hub = { hub: 'default' };
  const section = { workspace: ws };
  await file.update(hub, { server: 'http://mapping-config.invalid:1' }, file.read(hub));
  await file.update(section, { name: 'ws', project: { polyforge: hub } }, file.read(section));
  return { dir, ws, file, env: { XDG_CONFIG_HOME: xdg }, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function writeDevelopLane(root: string): string {
  const steps = ['build', 'review', 'sync', 'verification', 'publish', 'merge'];
  const lane = join(root, 'develop');
  mkdirSync(join(lane, 'steps'), { recursive: true });
  writeFileSync(join(lane, 'LANE.md'), `---\nformat: 1\nlane: develop\nsummary: test lane develop\nsteps:\n${steps.map((s) => `  - { id: ${s}, run: session, brief: steps/${s}.md }\n`).join('')}---\n`);
  for (const s of steps) writeFileSync(join(lane, 'steps', `${s}.md`), `---\nname: ${s}\ndescription: test definition ${s}\n---\n\nRun ${s}.\n`);
  return root;
}

export function writeSimpleLane(root: string, name: string, acceptance?: string): void {
  const dir = join(root, name);
  mkdirSync(join(dir, 'steps'), { recursive: true });
  const acc = acceptance ? `acceptance: ${acceptance}\n` : '';
  writeFileSync(join(dir, 'LANE.md'), `---\nformat: 1\nlane: ${name}\nsummary: test ${name}\n${acc}steps:\n  - { id: work, run: session, brief: steps/work.md }\n---\n`);
  writeFileSync(join(dir, 'steps', 'work.md'), '---\nname: work\ndescription: work\n---\n\nRun.\n');
}

export const cannedWI = JSON.stringify({
  id: 'wi_abc', slug: 'pf-42', seq: 42, project: 'polyforge', goal: 'the goal', status: 'ready', priority: 'normal', labels: ['a'],
  reporter: 'usr_1', created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z',
});

export function takeRequests(st: FakeStation): { method: string; path: string; body?: unknown }[] {
  return st.seen.splice(0).map(({ method, path, body }) => ({ method, path, ...(body !== '' && { body: JSON.parse(body) }) }));
}
