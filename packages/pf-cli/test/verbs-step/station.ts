// station.ts — the C6 verb tests' fixtures (polyforge#286 dev.29 C6): a
// fake station on a unix socket that records every request and answers
// from a handler, an in-process pf run with an isolated environment (Go's
// runPf), and the cli-unit goldens' records.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run, type Command } from '../../src/kernel/index.ts';
import { assertIsolated } from '../isolation.ts';

/** The repository root (this file is packages/pf-cli/test/verbs-step/station.ts). */
export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

/** One request the fake station saw. */
export interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

/** The handler's answer: status (default 200) and body. */
export interface Answer {
  status?: number;
  body: string;
}

/** A fake station listening on dir/polyforge.sock. */
export interface FakeStation {
  sock: string;
  seen: Seen[];
  close(): Promise<void>;
}

/** Starts a fake station answering every request with handler(req). */
export async function fakeStation(handler: (req: Seen) => Answer): Promise<FakeStation> {
  const dir = mkdtempSync(join(tmpdir(), 'c6-st-'));
  const sock = join(dir, 'polyforge.sock');
  const seen: Seen[] = [];
  const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const s: Seen = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
      seen.push(s);
      const a = handler(s);
      res.writeHead(a.status ?? 200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(a.body);
    });
  });
  await new Promise<void>((ok) => srv.listen(sock, ok));
  return {
    sock,
    seen,
    async close() {
      await new Promise<void>((ok) => srv.close(() => ok()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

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

/** One run's outcome. */
export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * One in-process pf run (Go's runPf): env is the whole environment over a
 * fresh HOME and XDG_CONFIG_HOME (no real cli.toml is ever read);
 * process.env is swapped for the run because pf-core's config reads it.
 */
export async function runPf(argv: string[], env: Record<string, string>, opts: { stdin?: string | Buffer; cwd?: string; table?: readonly Command[]; now?: () => Date } = {}): Promise<RunResult> {
  const home = mkdtempSync(join(tmpdir(), 'c6-home-'));
  const xdg = mkdtempSync(join(tmpdir(), 'c6-xdg-'));
  const full: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: home, XDG_CONFIG_HOME: xdg, POLYFORGE_DATA_DIR: join(home, 'data'), ...env };
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) delete process.env[k];
  Object.assign(process.env, full);
  const out = new Sink();
  const err = new Sink();
  const input = Buffer.isBuffer(opts.stdin) ? opts.stdin : Buffer.from(opts.stdin ?? '');
  try {
    assertIsolated(full, 'verbs-step/station.ts runPf');
    const code = await run(argv, { stdin: { readAll: () => input }, stdout: out, stderr: err, env: full, cwd: opts.cwd ?? home, now: opts.now }, { commands: opts.table });
    return { code, stdout: out.text(), stderr: err.text() };
  } finally {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, saved);
    rmSync(home, { recursive: true, force: true });
    rmSync(xdg, { recursive: true, force: true });
  }
}

/** One line of a cli-unit golden (conformance/golden/cli-unit/<Test>.jsonl). */
export interface GoldenRec {
  kind: string;
  run: number;
  argv?: string[];
  method?: string;
  path?: string;
  body?: string;
  response?: string;
  status?: number;
  stdout?: string;
  stderr?: string;
  exit?: number;
  headers?: Record<string, string>;
}

/** The records of one golden Test. */
export function golden(test: string): GoldenRec[] {
  return readFileSync(join(repoRoot, 'conformance', 'golden', 'cli-unit', `${test}.jsonl`), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as GoldenRec);
}
