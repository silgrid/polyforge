// helpers.ts — the config verbs' test fixtures (polyforge#286 dev.29 C4): temp dirs, an in-process pf run
// (Go's runPf/Run), a fake station on a unix socket (Go's newFakeDaemon) and the lane fixtures (Go's
// workflowtest.WriteLaneUnchecked / newWfFixture).

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after } from 'node:test';
import { gotext } from '@polyforge/pf-core/config';
import { ContractVersion, load } from '@polyforge/pf-core/workflow';
import { run } from '../../src/kernel/index.ts';
import { assertIsolated } from '../isolation.ts';

/** The repository root (this file is packages/pf-cli/test/verbs-config/helpers.ts). */
export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

const made: string[] = [];
after(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

/** A fresh temp dir removed when the test file ends (t.TempDir()). */
export function tempDir(prefix = 'c4-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  made.push(d);
  return d;
}

/** A byte sink (a Writer). */
export class Sink {
  chunks: Buffer[] = [];
  write(c: string | Uint8Array): boolean {
    this.chunks.push(typeof c === 'string' ? Buffer.from(c, 'utf8') : Buffer.from(c));
    return true;
  }
  /** what was written, as a Go string */
  text(): string {
    return gotext.decodeGoString(Buffer.concat(this.chunks));
  }
}

/** A hermetic environment (Go's testenv + clearEnv): HOME, XDG_CONFIG_HOME, the data dir in a temp dir, no station. */
export function hermeticEnv(extra: Record<string, string> = {}): Record<string, string> {
  const root = tempDir('c4-env-');
  for (const d of ['home', 'xdg', 'data']) mkdirSync(join(root, d));
  return {
    PATH: process.env.PATH ?? '', HOME: join(root, 'home'), XDG_CONFIG_HOME: join(root, 'xdg'), POLYFORGE_DATA_DIR: join(root, 'data'),
    PF_DAEMON_SOCKET: join(root, 'data', 'none.sock'), ...extra,
  };
}

export interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

/** One in-process pf run: env is the whole environment (process.env is swapped for the run — pf-core reads it). */
export async function runPf(argv: string[], env: Record<string, string>, opts: { stdin?: string; cwd?: string } = {}): Promise<Ran> {
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) delete process.env[k];
  Object.assign(process.env, env);
  const out = new Sink();
  const err = new Sink();
  const input = Buffer.from(opts.stdin ?? '');
  try {
    assertIsolated(env, 'verbs-config/helpers.ts runPf');
    const code = await run(argv, { stdin: { readAll: () => input }, stdout: out, stderr: err, env: { ...env }, cwd: opts.cwd ?? process.cwd() });
    return { code, stdout: out.text(), stderr: err.text() };
  } finally {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

/** One request a fake station saw. */
export interface Seen {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export type Handler = (req: Seen, res: ServerResponse) => void | Promise<void>;

/** A fake station on a unix socket (Go's newFakeDaemon): answers through handler, records every request. */
export async function fakeStation(handler: Handler): Promise<{ sock: string; seen: Seen[]; close(): Promise<void> }> {
  const sock = join(tempDir('c4-sk-'), 'daemon.sock');
  const seen: Seen[] = [];
  const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const s: Seen = { method: req.method ?? '', path: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
      seen.push(s);
      Promise.resolve(handler(s, res)).catch((e: unknown) => {
        res.statusCode = 500;
        res.end(String(e));
      });
    });
  });
  await new Promise<void>((resolve) => srv.listen(sock, resolve));
  const close = () => new Promise<void>((resolve) => srv.close(() => resolve()));
  after(close);
  return { sock, seen, close };
}

/** Answers JSON. */
export function json(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

/** Go's workflowtest.WriteLaneUnchecked plus FillMissing: the lane's yaml with the contract header and a minimal definition per step. */
export function writeLane(root: string, name: string, front: string): string {
  const dir = join(root, name);
  mkdirSync(join(dir, 'steps'), { recursive: true });
  writeFileSync(join(dir, 'workflow.yaml'), `contract: ${ContractVersion}\nname: ${name}\ndescription: test lane ${name}\n` + front);
  for (const s of load(dir).lane?.steps ?? []) {
    writeFileSync(join(dir, 'steps', s.id + '.md'), `---\nname: ${s.id}\ndescription: test definition ${s.id}\n---\n\nRun ${s.id}.\n`);
  }
  return dir;
}

/** Go's newWfFixture: a cli.toml mapping ws (alpha, beta), two lanes and a station naming their workflows dir. */
export async function wfFixture(yaml: string): Promise<{ env: Record<string, string>; ws: string; workflowsDir: string; cfgPath: string; seen: Seen[] }> {
  const dir = tempDir('c4-wf-');
  const ws = join(dir, 'ws');
  const wf = join(dir, 'workflows');
  const xdg = join(dir, 'xdg');
  for (const d of [ws, join(xdg, 'polyforge'), join(wf, '_shared')]) mkdirSync(d, { recursive: true });
  const cfgPath = join(xdg, 'polyforge', 'cli.toml');
  writeFileSync(cfgPath, `server = "http://wf.invalid:1"\n\n[workspace."${ws}"]\nprojects = ["alpha", "beta"]\n`, { mode: 0o600 });
  writeLane(wf, 'feature-full', 'defaults:\n  model_candidates: [pi:ff-default]\nsteps:\n  - id: grill\n    model_candidates: [pi:ff-grill]\n  - id: spec\n  - id: plan\n    model_candidates: [pi:ff-plan]\n  - id: code\n    model_candidates: [pi:ff-code]\n');
  writeLane(wf, 'autopilot', 'steps:\n  - id: grill\n    model_candidates: [pi:ap-grill]\n  - id: code\n    model_candidates: [pi:ap-code]\n');
  if (yaml !== '') writeFileSync(join(ws, '.polyforge.yaml'), yaml, { mode: 0o600 });
  const st = await fakeStation((_req, res) => json(res, 200, { machine_id: 'm', workflows_dir: wf, jobs: [] }));
  return { env: hermeticEnv({ XDG_CONFIG_HOME: xdg, PF_DAEMON_SOCKET: st.sock }), ws, workflowsDir: wf, cfgPath, seen: st.seen };
}
